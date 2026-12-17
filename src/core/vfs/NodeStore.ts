/**
 * src/core/vfs/NodeStore.ts
 * Itera OS VFS v2: Metadata Storage Manager (IndexedDB + In-Memory Cache)
 */

import type { VfsNode } from './types';

/**
 * 起動時の読み込みで 1 回の `getAll()` が受け取る件数（T-0829）。
 *
 * IndexedDB の 1 回の応答には大きさの上限がある（Chromium で約 246 MiB）。全ノードを 1 回で受け取ると、
 * ノードの合計がそれを超えた VFS は起動できなくなる（2026-11-12、同期先 143,800 ファイルの VFS で
 * `The serialized value is too large`）。件数で区切れば、1 回の応答はノードの数に依らない。
 */
export const LOAD_PAGE_SIZE = 5000;

/**
 * 主キーの順に `pageSize` 件ずつ読み、全部をつないで返す。1 つの読み取りトランザクションの中で読むので、
 * 読んでいる間に書き込みが割り込んでも、どの時点かの一貫した写しになる。
 */
export function readAllPaged<T>(
  db: IDBDatabase,
  storeName: string,
  pageSize: number,
  keyOf: (value: T) => IDBValidKey,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction([storeName], 'readonly');
    } catch (err) {
      return reject(err);
    }
    const store = transaction.objectStore(storeName);
    const out: T[] = [];
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    transaction.onabort = () => fail(transaction.error);

    const readPage = (after: IDBValidKey | undefined) => {
      let request: IDBRequest;
      try {
        const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
        request = store.getAll(range, pageSize);
      } catch (err) {
        return fail(err);
      }
      request.onsuccess = () => {
        if (settled) return;
        const page = request.result as T[];
        for (const value of page) out.push(value);
        if (page.length < pageSize) {
          settled = true;
          resolve(out);
        } else {
          readPage(keyOf(page[page.length - 1]));
        }
      };
      request.onerror = () => fail(request.error);
    };
    readPage(undefined);
  });
}

export class NodeStore {
  private dbName = 'itera_vfs_v2';
  private storeName = 'nodes';

  private memoryMap: Map<string, VfsNode> = new Map();
  private dbPromise: Promise<IDBDatabase>;

  // 親ノードID -> (子ノード名 -> 子ノードID) のインデックス
  private childrenIndex: Map<string | null, Map<string, string>> = new Map();

  // OS全体の合計ファイルサイズ (O(1)トラッキング用)
  private totalSize: number = 0;

  constructor() {
    this.dbPromise = this._initDB();
  }

  private _initDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);

      request.onerror = (e) => {
        console.error('[NodeStore] IndexedDB Open Error:', (e.target as any).error);
        reject((e.target as any).error);
      };

      request.onupgradeneeded = (e) => {
        const db = (e.target as any).result as IDBDatabase;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'id' });
        }
      };

      request.onsuccess = (e) => {
        const db = (e.target as any).result as IDBDatabase;
        this.watchStorageLoss(db);
        resolve(db);
      };
    });
  }

  private storageLossHandler: ((reason: 'close' | 'versionchange') => void) | null = null;

  /**
   * 動作中に DB が外から消された／閉じられたときの受け手（T-0382・T-0383）。
   * 受け手は起動時に SystemBootstrapper が付ける。付ける前に届いた分は捨てる（起動中は起動の失敗として出る）。
   */
  setStorageLossHandler(handler: (reason: 'close' | 'versionchange') => void): void {
    this.storageLossHandler = handler;
  }

  private watchStorageLoss(db: IDBDatabase): void {
    // close: ブラウザが接続を強制的に閉じた（サイトデータの消去・容量逼迫での退避）
    db.onclose = () => this.storageLossHandler?.('close');
    // versionchange: 別の接続（別タブの初期化・消去）が DB を消そうとしている。
    // こちらが閉じないと相手は blocked のまま。閉じてから知らせる。
    db.onversionchange = () => {
      try {
        db.close();
      } catch {
        /* noop */
      }
      this.storageLossHandler?.('versionchange');
    };
  }

  private async _tx(mode: IDBTransactionMode, callback: (store: IDBObjectStore) => IDBRequest): Promise<any> {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.storeName], mode);
      const store = transaction.objectStore(this.storeName);

      let request: IDBRequest;
      try {
        request = callback(store);
      } catch (err) {
        return reject(err);
      }

      request.onsuccess = (e) => resolve((e.target as any).result);
      request.onerror = (e) => reject((e.target as any).error);
    });
  }

  async loadAll(): Promise<void> {
    const db = await this.dbPromise;
    let nodes: VfsNode[];
    try {
      nodes = await readAllPaged<VfsNode>(db, this.storeName, LOAD_PAGE_SIZE, (node) => node.id);
    } catch (e) {
      console.error('[NodeStore] Failed to load metadata:', e);
      throw e;
    }

    // 全部読めてから差し替える（途中で失敗したら、メモリは前の状態のまま）
    this.memoryMap.clear();
    for (const node of nodes) {
      this.memoryMap.set(node.id, node);
    }

    // メモリマップのロード完了後にインデックスを構築
    this.rebuildIndex();

    console.log(`[NodeStore] Boot complete. Loaded ${this.memoryMap.size} metadata nodes into memory.`);
  }

  // --- Index Management ---

  private _addToIndex(node: VfsNode): void {
    if (!this.childrenIndex.has(node.parentId)) {
      this.childrenIndex.set(node.parentId, new Map());
    }
    this.childrenIndex.get(node.parentId)!.set(node.name, node.id);
  }

  private _removeFromIndex(node: VfsNode): void {
    const siblings = this.childrenIndex.get(node.parentId);
    if (siblings) {
      siblings.delete(node.name);
      if (siblings.size === 0) {
        this.childrenIndex.delete(node.parentId);
      }
    }
  }

  public rebuildIndex(): void {
    this.childrenIndex.clear();
    this.totalSize = 0;
    for (const node of this.memoryMap.values()) {
      this._addToIndex(node);
      if (node.kind === 'file' && node.meta.syncState !== 'stub') {
        this.totalSize += node.meta.size || 0;
      }
    }
    console.log(
      `[NodeStore] Rebuilt index for ${this.memoryMap.size} nodes. Total size: ${(this.totalSize / 1024 / 1024).toFixed(2)} MB`,
    );
  }

  public getChildId(parentId: string | null, name: string): string | undefined {
    return this.childrenIndex.get(parentId)?.get(name);
  }

  public getChildren(parentId: string | null): VfsNode[] {
    const siblings = this.childrenIndex.get(parentId);
    if (!siblings) return [];

    const children: VfsNode[] = [];
    for (const id of siblings.values()) {
      const node = this.memoryMap.get(id);
      if (node) children.push(node);
    }
    return children;
  }

  // --- Core API ---

  getTotalSize(): number {
    return this.totalSize;
  }

  /** 全ノードの数（ファイル＋フォルダ。stub・ゴミ箱・system/ の下も）。数の上限が見る（T-0830） */
  getNodeCount(): number {
    return this.memoryMap.size;
  }

  getNode(id: string): VfsNode | undefined {
    return this.memoryMap.get(id);
  }

  getAllNodes(): IterableIterator<VfsNode> {
    return this.memoryMap.values();
  }

  async putNode(node: VfsNode): Promise<void> {
    await this.commitTransaction([node], []);
  }

  async deleteNode(id: string): Promise<void> {
    await this.commitTransaction([], [id]);
  }

  /**
   * 複数の追加・更新と削除を、単一のIndexedDBトランザクションでアトミックに実行する
   * トランザクションが成功した場合のみ、メモリ上のマップとインデックスを更新する。
   */
  async commitTransaction(puts: VfsNode[], deletes: string[]): Promise<void> {
    const db = await this.dbPromise;

    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);

      transaction.oncomplete = () => {
        // DBへの書き込みが完全に成功した場合のみ、メモリとインデックスを更新する
        for (const id of deletes) {
          const existing = this.memoryMap.get(id);
          if (existing) {
            if (existing.kind === 'file' && existing.meta.syncState !== 'stub') {
              this.totalSize -= existing.meta.size || 0;
            }
            this._removeFromIndex(existing);
            this.memoryMap.delete(id);
          }
        }

        for (const node of puts) {
          const existing = this.memoryMap.get(node.id);
          if (existing) {
            if (existing.kind === 'file' && existing.meta.syncState !== 'stub') {
              this.totalSize -= existing.meta.size || 0;
            }
            this._removeFromIndex(existing);
          }

          if (node.kind === 'file' && node.meta.syncState !== 'stub') {
            this.totalSize += node.meta.size || 0;
          }

          this.memoryMap.set(node.id, node);
          this._addToIndex(node);
        }

        resolve();
      };

      transaction.onerror = (e) => {
        console.error('[NodeStore] Transaction failed:', (e.target as any).error);
        reject((e.target as any).error);
      };

      // IndexedDBのトランザクション内では同期的にリクエストを発行する必要がある
      for (const id of deletes) {
        store.delete(id);
      }
      for (const node of puts) {
        store.put(node);
      }
    });
  }

  async clearAll(): Promise<void> {
    this.memoryMap.clear();
    this.childrenIndex.clear();
    await this._tx('readwrite', (store) => store.clear());
    console.log('[NodeStore] All metadata cleared.');
  }

  /**
   * 現在のインデックス（メタデータ）をJSON文字列としてエクスポートする
   */
  exportIndex(): string {
    const nodes = Array.from(this.memoryMap.values());
    return JSON.stringify(nodes); // 容量が小さいためインデントなしで圧縮
  }

  /**
   * JSON文字列からインデックス（メタデータ）をインポートし、DBを上書きする
   */
  async importIndex(jsonStr: string): Promise<void> {
    try {
      const nodes: VfsNode[] = JSON.parse(jsonStr);
      if (!Array.isArray(nodes)) {
        throw new Error('Invalid index format: expected an array of nodes.');
      }

      // 既存のデータを全クリア
      await this.clearAll();

      // トランザクションを使って安全かつ一気に挿入する
      const db = await this.dbPromise;
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction([this.storeName], 'readwrite');
        const store = transaction.objectStore(this.storeName);

        transaction.oncomplete = () => {
          // データベースへの挿入が成功したら、メモリ上のマップも更新する
          for (const node of nodes) {
            this.memoryMap.set(node.id, node);
          }

          // 一括インポート後にインデックスを再構築
          this.rebuildIndex();

          console.log(`[NodeStore] Successfully imported ${nodes.length} nodes from backup.`);
          resolve();
        };

        transaction.onerror = (e) => reject((e.target as any).error);

        // すべてのノードをputする（一括コミットされる）
        for (const node of nodes) {
          store.put(node);
        }
      });
    } catch (e) {
      console.error(`[NodeStore] Failed to import index:`, e);
      throw e;
    }
  }
}

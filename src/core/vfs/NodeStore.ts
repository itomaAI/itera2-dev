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
 * 1 つの取引にまとめる確定の上限（ノードの数。puts と deletes の合計）（T-1441）。
 *
 * 取引が飛んでいる間に来た確定は、次の取引 1 つにまとめる（`NodeStore.commitTransaction`）。束が大きいと、
 * その取引の確定と、終わった後のメモリの更新の間、ホストが止まる（2026-12-18 の測り: 500 件の束では止まらず、
 * 2,000 件の束では 148 ms 止まった）。上限を超える分は次の束へ（順は保つ）。上限より大きい 1 件は、それだけで 1 つの取引。
 */
export const GROUP_COMMIT_MAX_NODES = 500;

/** ストアに書く仕事の列の 1 件（T-1441）。確定は束にまとめてよい。仕切りは、自分だけで 1 つの取引 */
type CommitJob = {
  kind: 'commit';
  puts: VfsNode[];
  deletes: string[];
  resolve: () => void;
  reject: (err: unknown) => void;
};
type BarrierJob = {
  kind: 'barrier';
  run: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
};
type WriteJob = CommitJob | BarrierJob;
type CommitResult = { ok: true } | { ok: false; error: unknown };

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

  /** 開けた DB（開くまでは null）。開いていれば、確定はその場で取引を開ける */
  private db: IDBDatabase | null = null;

  /**
   * ストアに書く仕事の列（T-1441）。確定（commitTransaction）と仕切り（clearAll・importIndex）が、頼まれた順に並ぶ。
   * 流れているのはいつも 1 つ（取引 1 つ・束のやり直し・仕切り）で、その間に来た仕事はここで待つ。
   */
  private writeQueue: WriteJob[] = [];
  private draining = false;

  constructor() {
    this.dbPromise = this._initDB();
    this.dbPromise.then(
      (db) => {
        this.db = db;
      },
      () => undefined, // 開けなかったことは、使う側（loadAll・確定）がそれぞれ受け取る
    );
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
   * 複数の追加・更新と削除を、アトミックに確定する。DB に確定してから、メモリ上のマップとインデックスを更新する。
   *
   * 確定をまとめる（T-1441）: 取引が飛んでいないときは、その場で取引を 1 つ開く（今までと同じ）。飛んでいる間に
   * 来た確定は列で待ち、飛んでいる取引が終わったら、溜まった分を次の取引 1 つにまとめる（上限
   * GROUP_COMMIT_MAX_NODES）。束が成功したら、頼まれた順に、仕事ごとにメモリを更新して約束を果たす。
   * 束が失敗したら、その束の仕事を頼まれた順に 1 件ずつ、自分だけの取引でやり直す（悪い 1 件だけが断られる）。
   * 1 つの仕事の中が割れることは無い。メモリが DB を追い越すことも無い。
   */
  commitTransaction(puts: VfsNode[], deletes: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.writeQueue.push({ kind: 'commit', puts: [...puts], deletes: [...deletes], resolve, reject });
      this._pump();
    });
  }

  /**
   * 列の仕切り（T-1441）。列に在る仕事と飛んでいる取引が全部終わってから `run` を走らせ、終わるまで後ろは待つ。
   * 束には混ぜない。列が空なら、その場で（同期に）走り始める。
   */
  private _enqueueBarrier(run: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.writeQueue.push({ kind: 'barrier', run, resolve, reject });
      this._pump();
    });
  }

  private _pump(): void {
    if (this.draining) return;
    this.draining = true;
    this._drain()
      .catch((err) => console.error('[NodeStore] Write queue stopped unexpectedly:', err))
      .finally(() => {
        this.draining = false;
        if (this.writeQueue.length > 0) this._pump();
      });
  }

  private async _drain(): Promise<void> {
    while (this.writeQueue.length > 0) {
      const head = this.writeQueue[0];
      if (head.kind === 'barrier') {
        this.writeQueue.shift();
        try {
          await head.run();
          head.resolve();
        } catch (err) {
          head.reject(err);
        }
        continue;
      }

      const batch = this._takeBatch();
      let db = this.db;
      if (!db) {
        try {
          db = await this.dbPromise;
          this.db = db;
        } catch (err) {
          for (const job of batch) job.reject(err);
          continue;
        }
      }

      const result = await this._runCommit(db, batch);
      if (result.ok) {
        this._settleCommitted(batch);
        continue;
      }
      if (batch.length === 1) {
        this._failCommit(batch[0], result.error);
        continue;
      }
      // 束が失敗した: 頼まれた順に 1 件ずつ、自分だけの取引でやり直す（その間に来た確定は列で待つ）
      for (const job of batch) {
        const one = await this._runCommit(db, [job]);
        if (one.ok) this._settleCommitted([job]);
        else this._failCommit(job, one.error);
      }
    }
  }

  /** 列の頭から、続いている確定を上限まで取る（仕切りの手前で止まる）。少なくとも 1 件 */
  private _takeBatch(): CommitJob[] {
    const batch: CommitJob[] = [];
    let nodes = 0;
    while (this.writeQueue.length > 0) {
      const next = this.writeQueue[0];
      if (next.kind !== 'commit') break;
      const size = next.puts.length + next.deletes.length;
      if (batch.length > 0 && nodes + size > GROUP_COMMIT_MAX_NODES) break;
      this.writeQueue.shift();
      batch.push(next);
      nodes += size;
    }
    return batch;
  }

  /**
   * 仕事を 1 つの readwrite の取引で書く。完了で ok。要求の失敗（onerror）・中断（onabort。確定の時の容量の超過など）・
   * 取引を開けない・put が同期に投げる（このときは取引を中断して、何も確定させない）は、どれも失敗。
   */
  private _runCommit(db: IDBDatabase, jobs: CommitJob[]): Promise<CommitResult> {
    return new Promise((resolve) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error });
      };

      let transaction: IDBTransaction;
      try {
        transaction = db.transaction([this.storeName], 'readwrite');
      } catch (err) {
        return fail(err);
      }
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve({ ok: true });
      };
      transaction.onerror = (e) => fail((e.target as any)?.error ?? transaction.error);
      transaction.onabort = () => fail(transaction.error ?? new Error('[NodeStore] Transaction aborted'));

      // IndexedDBのトランザクション内では同期的にリクエストを発行する必要がある
      try {
        const store = transaction.objectStore(this.storeName);
        for (const job of jobs) {
          for (const id of job.deletes) {
            store.delete(id);
          }
          for (const node of job.puts) {
            store.put(node);
          }
        }
      } catch (err) {
        try {
          transaction.abort();
        } catch {
          /* 既に終わっている */
        }
        fail(err);
      }
    });
  }

  /** 確定した仕事を、頼まれた順に、メモリへ入れてから果たす */
  private _settleCommitted(jobs: CommitJob[]): void {
    for (const job of jobs) {
      try {
        this._applyToMemory(job.puts, job.deletes);
      } catch (err) {
        console.error('[NodeStore] Failed to apply a committed transaction to memory:', err);
        job.reject(err);
        continue;
      }
      job.resolve();
    }
  }

  private _failCommit(job: CommitJob, error: unknown): void {
    console.error('[NodeStore] Transaction failed:', error);
    job.reject(error);
  }

  /** DBへの書き込みが完全に成功した後にだけ呼ぶ。メモリとインデックスを更新する */
  private _applyToMemory(puts: VfsNode[], deletes: string[]): void {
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
  }

  /**
   * 全メタデータを消す。列の仕切り（T-1441）: 先に頼まれた確定が全部終わってから走り、終わるまで後の確定は待つ。
   * メモリを空にするのは、仕切りの番が来て、自分の取引を開く時（DB より前に空にする点は前のまま）。
   */
  async clearAll(): Promise<void> {
    await this._enqueueBarrier(() => this._clearNow());
  }

  private async _clearNow(): Promise<void> {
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
   * JSON文字列からインデックス（メタデータ）をインポートし、DBを上書きする。
   * 列の仕切り（T-1441）: 消す取引と入れる取引を、先に頼まれた確定の後に続けて走らせ、その間に確定は割り込まない。
   */
  async importIndex(jsonStr: string): Promise<void> {
    try {
      const nodes: VfsNode[] = JSON.parse(jsonStr);
      if (!Array.isArray(nodes)) {
        throw new Error('Invalid index format: expected an array of nodes.');
      }

      await this._enqueueBarrier(async () => {
        // 既存のデータを全クリア
        await this._clearNow();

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
          // 中断だけで終わったとき（確定の時の容量の超過など）も断る。断らないと列が止まる
          transaction.onabort = () => reject(transaction.error ?? new Error('[NodeStore] Import aborted'));

          // すべてのノードをputする（一括コミットされる）
          for (const node of nodes) {
            store.put(node);
          }
        });
      });
    } catch (e) {
      console.error(`[NodeStore] Failed to import index:`, e);
      throw e;
    }
  }
}

/**
 * src/core/vfs/operations/BaseOperation.ts
 * Itera OS VFS v2: Base Operation Pipeline
 */

import { SYSTEM_PRINCIPAL, type ContentRef, type Principal, type VfsNode } from '../types';
import type { NodeStore } from '../NodeStore';
import { isContentMissing, type ContentStore } from '../ContentStore';
import type { PathResolver } from '../PathResolver';
import type { VfsEventBus } from '../VfsEventBus';
import type { VfsLockManager } from '../VfsLockManager';
import type { VfsAuth } from '../VfsAuth';
import type { VfsService } from '../VfsService';
import { VfsTransaction } from '../VfsTransaction';
import type { ProviderManager } from '../ProviderManager';
import { generateId } from '../../../utils/id';
import { VFS_HARD_LIMITS } from '../../../config/constants';
import { VfsError } from '../VfsError';
import { DEFAULT_NODE_LIMITS, nodeLimitMessage, type NodeLimits } from '../nodeLimits';

export interface VfsContext {
  nodeStore: NodeStore;
  contentStore: ContentStore;
  pathResolver: PathResolver;
  eventBus: VfsEventBus;
  lockManager: VfsLockManager;
  auth: VfsAuth;
  vfs: VfsService; // 再帰的なhydrateなどに必要
  providerManager?: ProviderManager;
  /** ノードの数の上限（T-0830）。VfsService.setNodeLimits が置き換える。無ければ既定 */
  nodeLimits?: NodeLimits;
  /**
   * 数を確かめてから書き終わる（commit する）までの間の「作ることにした数」（T-0830）。
   * 確かめと commit の間には await が在るので、並んで走る作成どうしが同じ空きを数えないよう、ここに積む。
   * 無ければ最初に使う操作が作る
   */
  nodeReservation?: { pending: number };
}

/**
 * OS 自身（SYSTEM_PRINCIPAL）か。数の上限はこの主体を断らない（T-0830）。
 * 既に線を越えた環境でも、ログ・設定・配信物の展開・会話の添付の保存が止まらず、OS が起動するため。
 * ゲストが渡せる `opts.system` は見ない（`fs:write` は opts をそのまま渡す）。特権の表に載ったデーモンの
 * 主体（`{ type: 'system', id: アプリ }`）も免除しない —— 同期の stub は断る側に入る。
 * 免除は主体の値で決める。登録簿（誰でも書ける）に特権のファイルのパスと id `kernel` を書けば、その個体はここを
 * 抜けうる。数の上限は資源の守りで権限の境界ではない（設定 preferences.vfsNodeLimits で誰でも上げられる）ので、残してある。
 */
export function isKernelPrincipal(principal: Principal): boolean {
  return principal.type === SYSTEM_PRINCIPAL.type && principal.id === SYSTEM_PRINCIPAL.id;
}

/**
 * 錠の中で開こうとした中身が、手元に無かった（stub になっていた・鍵が無かった）という合図（T-1432）。
 * 錠の中では取り寄せられない —— 取り寄せはプロバイダが同じパスへ書くので、錠の中で待つと互いに待って止まる。
 * 投げて錠を出て、読みの口（VfsService。stub に直す・取り寄せる）を通してから、操作をやり直す。
 */
export class ContentAbsent extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`The contents of ${path} are not on this device.`);
    this.name = 'ContentAbsent';
    this.path = path;
  }
}

/** {@link ContentAbsent} で出てきた操作が、やり直す上限 */
const CONTENT_RETRIES = 3;

export abstract class BaseOperation<TArgs, TReturn> {
  protected ctx: VfsContext;
  /** この操作を起こした個体の印（T-0903）。省けば主体の id（個体が 1 つの者） */
  protected origin: string | undefined;

  constructor(ctx: VfsContext, origin?: string) {
    this.ctx = ctx;
    this.origin = origin;
  }

  /**
   * 錠の中で、ノードの中身を開く（T-1432）。手元に無ければ（stub・鍵が無い）{@link ContentAbsent} を投げる。
   * {@link retryWithContent} の中で使う。中身を持たないファイル（stub でなく contentRef も無い）は `whenEmpty`。
   */
  protected async openHeld<T>(
    node: VfsNode,
    path: string,
    read: (ref: ContentRef) => Promise<T>,
    whenEmpty: () => T,
  ): Promise<T> {
    if (node.meta.syncState === 'stub') throw new ContentAbsent(path);
    const ref = node.contentRef;
    if (!ref) return whenEmpty();
    try {
      return await read(ref);
    } catch (e) {
      if (isContentMissing(e) && e.key === ref.key) throw new ContentAbsent(path);
      throw e;
    }
  }

  /**
   * 操作を走らせ、{@link ContentAbsent} で出てきたら、`materialize`（錠の外）で中身を手元に置いてからやり直す（T-1432）。
   * 取り寄せられなければ `materialize` が投げる（ESTUB）ので、そこで止まる（何も書かない）。
   */
  protected async retryWithContent<T>(
    run: () => Promise<T>,
    materialize: (absent: ContentAbsent) => Promise<void>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (e) {
        if (!(e instanceof ContentAbsent)) throw e;
        if (attempt >= CONTENT_RETRIES) throw new VfsError('ESTUB', `${e.message} Nothing was changed.`);
        await materialize(e);
      }
    }
  }

  abstract execute(principal: Principal, args: TArgs): Promise<TReturn>;

  protected generateId(): string {
    return generateId();
  }

  protected async calculateHash(content: string | Uint8Array | Blob): Promise<string> {
    let data: BufferSource;
    if (typeof content === 'string') {
      data = new TextEncoder().encode(content);
    } else if (content instanceof Uint8Array) {
      // view をそのまま渡す。`.buffer` を取ると byteOffset / byteLength が落ち、view の外（例: zip 全体）まで
      // hash に入る。ゲストが subarray を書くと中身は正しいのに hash だけが元の束の値になった（T-0716）
      data = content as Uint8Array<ArrayBuffer>;
    } else if (content instanceof Blob) {
      data = await content.arrayBuffer();
    } else {
      return '';
    }
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  protected checkQuota(sizeDelta: number, isSystem: boolean): void {
    if (sizeDelta <= 0) return; // 削除や縮小の場合は無条件で許可

    const currentSize = this.ctx.nodeStore.getTotalSize();
    const newSize = currentSize + sizeDelta;
    let limit = VFS_HARD_LIMITS.MAX_STORAGE_BYTES;

    // ユーザー/Guest操作の場合はシステム予約領域を差し引いた値を上限とする
    if (!isSystem) {
      limit -= VFS_HARD_LIMITS.SYSTEM_RESERVE_BYTES;
    }

    if (newSize > limit) {
      throw new VfsError('ENOSPC', `VFS Quota Exceeded. Storage is full.`);
    }
  }

  /**
   * ノードを `adding` 個作ってよいか（T-0830）。「いまの数＋作る数 > 断る数」なら ENOSPC。
   * 呼ぶのはノードを作る所だけ（新しいファイル・フォルダ・stub・コピー・それらの親フォルダ）。
   * 上書き・追記・改名・移動・削除・ゴミ箱から戻すは呼ばない（戻す・移すで作る親フォルダも数えない）。
   */
  protected checkNodeLimit(principal: Principal, adding: number): void {
    if (adding <= 0) return;
    if (isKernelPrincipal(principal)) return;
    const max = (this.ctx.nodeLimits ?? DEFAULT_NODE_LIMITS).max;
    // 並んで走る作成が「作ることにした」数も数える（まだ commit されていない分）
    const used = this.ctx.nodeStore.getNodeCount() + (this.ctx.nodeReservation?.pending ?? 0);
    if (used + adding > max) throw new VfsError('ENOSPC', nodeLimitMessage(used, adding, max));
  }

  /**
   * 錠の中の作る所を包む（T-0830）。`reserve(n)` は数を確かめ（超えるなら ENOSPC）、n を「作ることにした数」に積む。
   * 積んだ分は、fn が終わったとき（commit の後・失敗したとき）に必ず下ろす。OS 自身（SYSTEM_PRINCIPAL）は積まない。
   */
  protected async withNodeReservation<T>(
    principal: Principal,
    fn: (reserve: (adding: number) => void) => Promise<T>,
  ): Promise<T> {
    const r = (this.ctx.nodeReservation ??= { pending: 0 });
    let held = 0;
    const reserve = (adding: number) => {
      this.checkNodeLimit(principal, adding);
      if (adding <= 0 || isKernelPrincipal(principal)) return;
      r.pending += adding;
      held += adding;
    };
    try {
      return await fn(reserve);
    } finally {
      r.pending -= held;
    }
  }

  /**
   * 正規化したパスについて、まだ無いノードの数（そのパス自身と、無い親フォルダ）。根は数えない。
   * 途中にファイルが在れば、そこで止める（作るときに ENOTDIR になる）。
   */
  protected countMissingNodes(normPath: string): number {
    let p = normPath;
    let n = 0;
    while (p) {
      if (this.ctx.pathResolver.getIdByPath(p) !== undefined) break;
      n++;
      const i = p.lastIndexOf('/');
      p = i < 0 ? '' : p.slice(0, i);
    }
    return n;
  }

  protected calculateSize(content: string | Uint8Array | Blob): number {
    if (typeof content === 'string') {
      return new Blob([content]).size;
    } else if (content instanceof Uint8Array) {
      return content.byteLength;
    } else if (content instanceof Blob) {
      return content.size;
    }
    return 0;
  }

  protected createTransaction(principal: Principal): VfsTransaction {
    return new VfsTransaction(this.ctx.nodeStore, this.ctx.pathResolver, this.ctx.eventBus, principal, this.origin);
  }

  /**
   * フォルダを（無ければ親ごと）作る。`countNodes` が true なら、作る 1 つずつに数の上限を当てる
   * （作る操作の親フォルダ）。改名・移動・ゴミ箱へ・ゴミ箱から戻すは false（断らない操作。T-0830）。
   */
  protected async ensureDir(principal: Principal, path: string, countNodes = false): Promise<string | null> {
    const normPath = this.ctx.pathResolver.normalizePath(path);
    if (!normPath) return null; // root

    const existingId = this.ctx.pathResolver.getIdByPath(normPath);
    if (existingId !== undefined && existingId !== null) {
      const node = this.ctx.nodeStore.getNode(existingId);
      if (node?.kind !== 'directory') throw new VfsError('ENOTDIR', `Path exists but is not a directory: ${normPath}`);
      return existingId;
    }

    const parts = normPath.split('/');
    const name = parts.pop()!;
    const parentPath = parts.join('/');

    const parentId = await this.ensureDir(principal, parentPath, countNodes);

    return this.ctx.lockManager.acquire(normPath, () =>
      this.withNodeReservation(principal, async (reserveNodes) => {
        const reCheckId = this.ctx.pathResolver.getIdByPath(normPath);
        if (reCheckId !== undefined && reCheckId !== null) {
          const node = this.ctx.nodeStore.getNode(reCheckId);
          if (node?.kind !== 'directory')
            throw new VfsError('ENOTDIR', `Path exists but is not a directory: ${normPath}`);
          return reCheckId;
        }

        this.ctx.auth.checkNodePermission(principal, parentId, 'write');
        if (countNodes) reserveNodes(1);

        const newNode: VfsNode = {
          id: this.generateId(),
          name,
          parentId,
          kind: 'directory',
          flags: { isSystem: false, isTrashed: false },
          meta: { size: 0, createdAt: Date.now(), updatedAt: Date.now(), version: 1 },
          acl: this.ctx.auth.getDefaultAcl(principal, parentId),
        };

        const tx = this.createTransaction(principal);
        tx.put(newNode);
        await tx.commit();

        return newNode.id;
      }),
    );
  }
}

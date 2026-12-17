/**
 * src/core/vfs/operations/WriteOps.ts
 * Itera OS VFS v2: File and Directory Creation/Write Operations
 */

import { BaseOperation } from './BaseOperation';
import type { ContentRef, Principal, VfsNode, VfsNodeMeta, WriteOptions, MkdirOptions, StubOptions } from '../types';
import { VfsError } from '../VfsError';
import { contentKey } from '../ContentStore';

export class MkdirOp extends BaseOperation<{ path: string; opts: MkdirOptions }, string> {
  async execute(principal: Principal, args: { path: string; opts: MkdirOptions }): Promise<string> {
    const { path } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);
    if (!normPath) return 'root';

    const parts = normPath.split('/');
    const name = parts.pop()!;
    const parentPath = parts.join('/');

    // 新しく作るなら、親フォルダの分も含めて 1 つも作る前に数の上限を見る（T-0830）
    if (this.ctx.pathResolver.getIdByPath(normPath) === undefined)
      this.checkNodeLimit(principal, this.countMissingNodes(normPath));

    while (true) {
      let shouldRetry = false;
      const parentId = await this.ensureDir(principal, parentPath, true);

      const res = await this.ctx.lockManager.acquire(normPath, () =>
        this.withNodeReservation(principal, async (reserveNodes) => {
          if (parentId !== null && !this.ctx.nodeStore.getNode(parentId)) {
            shouldRetry = true;
            return null;
          }

          const existingId = this.ctx.pathResolver.getIdByPath(normPath);
          if (existingId !== undefined) throw new VfsError('EEXIST', `Path already exists: ${normPath}`);

          this.ctx.auth.checkNodePermission(principal, parentId, 'write');
          reserveNodes(1);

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

          return `Created directory: ${normPath}`;
        }),
      );

      if (shouldRetry) continue;
      return res!;
    }
  }
}

export class WriteFileOp extends BaseOperation<
  { path: string; content: string | Uint8Array | Blob; opts: WriteOptions },
  string
> {
  async execute(
    principal: Principal,
    args: { path: string; content: string | Uint8Array | Blob; opts: WriteOptions },
  ): Promise<string> {
    const { path, content, opts } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);
    if (!normPath) throw new VfsError('EINVAL', 'Cannot write to root path.');

    const parts = normPath.split('/');
    const name = parts.pop()!;
    const parentPath = parts.join('/');

    // 新しく作るなら、親フォルダの分も含めて 1 つも作る前に数の上限を見る（T-0830）
    if (this.ctx.pathResolver.getIdByPath(normPath) === undefined)
      this.checkNodeLimit(principal, this.countMissingNodes(normPath));

    while (true) {
      let shouldRetry = false;
      const parentId = await this.ensureDir(principal, parentPath, true);

      const res = await this.ctx.lockManager.acquire(normPath, () =>
        this.withNodeReservation(principal, async (reserveNodes) => {
          if (parentId !== null && !this.ctx.nodeStore.getNode(parentId)) {
            shouldRetry = true;
            return null;
          }

          const existingId = this.ctx.pathResolver.getIdByPath(normPath);
          let node: VfsNode;
          const now = Date.now();
          let eventType = 'create';

          // 版の照合（T-0715）。錠の中で見るので、ここで一致すれば書き終わるまで誰も割り込めない。
          // 「無い」は版 0 とみなす。読んだ版と違えば、何も書かずに断る（呼んだ側が読み直す）。
          if (opts.ifVersion !== undefined) {
            const current =
              existingId !== undefined && existingId !== null
                ? (this.ctx.nodeStore.getNode(existingId)?.meta.version ?? 0)
                : 0;
            if (current !== opts.ifVersion) {
              throw new VfsError(
                'ESTALE',
                `Stale write to ${normPath}: expected version ${opts.ifVersion} but the file is at version ${current}. Read it again and reapply the change.`,
              );
            }
          }

          if (existingId !== undefined && existingId !== null) {
            if (!opts.overwrite)
              throw new VfsError('EEXIST', `File already exists at ${normPath}. Set overwrite=true to overwrite.`);
            this.ctx.auth.checkNodePermission(principal, existingId, 'write');

            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            if (existingNode.kind === 'directory')
              throw new VfsError('EISDIR', `Cannot write file: A directory exists at ${normPath}`);

            node = { ...existingNode };
            // opts.meta は「実体化」のための口。スタブの中身を取り寄せただけで
            // 更新日時が今になってしまうのを避ける（T-0351）。指定が無ければ従来どおり now。
            node.meta = { ...node.meta, updatedAt: opts.meta?.updatedAt ?? now, version: node.meta.version + 1 };
            if (opts.meta?.createdAt) node.meta.createdAt = opts.meta.createdAt;
            delete node.meta.syncState;
            eventType = 'update';
          } else {
            this.ctx.auth.checkNodePermission(principal, parentId, 'write');
            reserveNodes(1);
            node = {
              id: this.generateId(),
              name,
              parentId,
              kind: 'file',
              flags: { isSystem: !!opts.system, isTrashed: false },
              meta: {
                size: 0,
                createdAt: opts.meta?.createdAt ?? now,
                updatedAt: opts.meta?.updatedAt ?? now,
                version: 1,
              },
              acl: this.ctx.auth.getDefaultAcl(principal, parentId),
            };
          }

          const newSize = this.calculateSize(content);
          let existingSize = 0;
          if (existingId !== undefined && existingId !== null) {
            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            existingSize = existingNode.meta.syncState === 'stub' ? 0 : existingNode.meta.size || 0;
          }
          const sizeDelta = newSize - existingSize;

          this.checkQuota(sizeDelta, !!opts.system);

          // 中身は常に新しい鍵（id@版）へ書き、ノードを差し替えた**あと**で古い鍵を捨てる（T-0791）。
          // 同じ鍵に上書きすると、その handle を持つゲストの資産が読めなくなる。古い鍵は誰かが持っていれば
          // ContentStore が孤児として残し、その保持者の kill で消す。
          const previousRef = node.contentRef;
          const contentRef = await this.ctx.contentStore.write(contentKey(node.id, node.meta.version), content);

          node.contentRef = contentRef;
          node.meta.size = newSize;
          node.meta.hash = await this.calculateHash(content);

          const tx = this.createTransaction(principal);
          tx.put(node);
          await tx.commit();

          if (previousRef && previousRef.key !== contentRef.key) await this.ctx.contentStore.delete(previousRef);

          return eventType === 'create' ? `Created ${normPath}` : `Overwrote ${normPath}`;
        }),
      );

      if (shouldRetry) continue;
      return res!;
    }
  }
}

export class AppendFileOp extends BaseOperation<{ path: string; content: string; opts: WriteOptions }, string> {
  /**
   * 追記は元の中身に依存する。中身が手元に無い（stub・鍵が無い）まま進めると「空に追記した結果」が置かれ、
   * 次の同期で向こうの中身がそれで上書きされる（T-0689）。錠の中で元の中身を開けなければ、錠を出て実体化してから
   * やり直す（取れなければ ESTUB で止まる。T-1432）。
   * ★ 実体化は錠の外で行う —— プロバイダが同じパスへ write するので、錠の中で待つと互いに待って止まる。
   */
  async execute(principal: Principal, args: { path: string; content: string; opts: WriteOptions }): Promise<string> {
    return this.retryWithContent(
      () => this.appendOnce(principal, args),
      async (absent) => {
        await this.ctx.vfs.readBlob(principal, absent.path);
      },
    );
  }

  private async appendOnce(
    principal: Principal,
    args: { path: string; content: string; opts: WriteOptions },
  ): Promise<string> {
    const { path, content, opts } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);
    if (!normPath) throw new VfsError('EINVAL', 'Cannot write to root path.');

    const parts = normPath.split('/');
    const name = parts.pop()!;
    const parentPath = parts.join('/');

    // 新しく作るなら、親フォルダの分も含めて 1 つも作る前に数の上限を見る（T-0830）
    if (this.ctx.pathResolver.getIdByPath(normPath) === undefined)
      this.checkNodeLimit(principal, this.countMissingNodes(normPath));

    while (true) {
      let shouldRetry = false;
      const parentId = await this.ensureDir(principal, parentPath, true);

      const res = await this.ctx.lockManager.acquire(normPath, () =>
        this.withNodeReservation(principal, async (reserveNodes) => {
          if (parentId !== null && !this.ctx.nodeStore.getNode(parentId)) {
            shouldRetry = true;
            return null;
          }

          const existingId = this.ctx.pathResolver.getIdByPath(normPath);
          let node: VfsNode;
          const now = Date.now();
          let existingContent = '';

          if (existingId !== undefined && existingId !== null) {
            this.ctx.auth.checkNodePermission(principal, existingId, 'write');
            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            if (existingNode.kind === 'directory')
              throw new VfsError('EISDIR', `Cannot append: A directory exists at ${normPath}`);

            existingContent = await this.openHeld(
              existingNode,
              normPath,
              (ref) => this.ctx.contentStore.readText(ref),
              () => '',
            );
            node = { ...existingNode };
            node.meta = { ...node.meta, updatedAt: now, version: node.meta.version + 1 };
            delete node.meta.syncState;
          } else {
            this.ctx.auth.checkNodePermission(principal, parentId, 'write');
            reserveNodes(1);
            node = {
              id: this.generateId(),
              name,
              parentId,
              kind: 'file',
              flags: { isSystem: !!opts.system, isTrashed: false },
              meta: { size: 0, createdAt: now, updatedAt: now, version: 1 },
              acl: this.ctx.auth.getDefaultAcl(principal, parentId),
            };
          }

          const newContent =
            existingContent + (existingContent && !existingContent.endsWith('\n') ? '\n' : '') + content;
          const newSize = this.calculateSize(newContent);
          let existingSize = 0;
          if (existingId !== undefined && existingId !== null) {
            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            existingSize = existingNode.meta.syncState === 'stub' ? 0 : existingNode.meta.size || 0;
          }
          const sizeDelta = newSize - existingSize;

          this.checkQuota(sizeDelta, !!opts.system);

          const previousRef = node.contentRef;
          node.contentRef = await this.ctx.contentStore.write(contentKey(node.id, node.meta.version), newContent);
          node.meta.size = newSize;
          node.meta.hash = await this.calculateHash(newContent);

          const tx = this.createTransaction(principal);
          tx.put(node);
          await tx.commit();

          if (previousRef && previousRef.key !== node.contentRef.key) await this.ctx.contentStore.delete(previousRef);

          return `Appended to ${normPath}`;
        }),
      );

      if (shouldRetry) continue;
      return res!;
    }
  }
}

export class CreateStubOp extends BaseOperation<
  { path: string; meta: Partial<VfsNodeMeta>; opts: StubOptions },
  string
> {
  async execute(
    principal: Principal,
    args: { path: string; meta: Partial<VfsNodeMeta>; opts: StubOptions },
  ): Promise<string> {
    const { path, meta } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);

    if (!normPath) throw new VfsError('EINVAL', 'Cannot create stub at root.');

    const parts = normPath.split('/');
    const name = parts.pop()!;
    const parentPath = parts.join('/');

    // 新しく作るなら、親フォルダの分も含めて 1 つも作る前に数の上限を見る（T-0830）
    if (this.ctx.pathResolver.getIdByPath(normPath) === undefined)
      this.checkNodeLimit(principal, this.countMissingNodes(normPath));

    while (true) {
      let shouldRetry = false;
      const parentId = await this.ensureDir(principal, parentPath, true);

      const res = await this.ctx.lockManager.acquire(normPath, () =>
        this.withNodeReservation(principal, async (reserveNodes) => {
          if (parentId !== null && !this.ctx.nodeStore.getNode(parentId)) {
            shouldRetry = true;
            return null;
          }

          const existingId = this.ctx.pathResolver.getIdByPath(normPath);
          let node: VfsNode;
          const now = Date.now();
          let previousRef: ContentRef | undefined;

          if (existingId !== undefined && existingId !== null) {
            this.ctx.auth.checkNodePermission(principal, existingId, 'write');
            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            if (existingNode.kind === 'directory')
              throw new VfsError('EISDIR', `Cannot create stub: Directory exists at ${normPath}`);

            previousRef = existingNode.contentRef;
            node = { ...existingNode };
            // 渡された meta が素直に勝つ。ここで updatedAt を now で塗ると、
            // 提供者が渡したホスト側の更新日時が潰れる（T-0351 / 実測: local_release で日付が今日になっていた）。
            node.meta = { ...node.meta, ...meta, syncState: 'stub', version: node.meta.version + 1 };
            delete node.contentRef;
          } else {
            this.ctx.auth.checkNodePermission(principal, parentId, 'write');
            reserveNodes(1);
            node = {
              id: this.generateId(),
              name,
              parentId,
              kind: 'file',
              flags: { isSystem: false, isTrashed: false },
              meta: {
                size: meta.size || 0,
                createdAt: meta.createdAt || now,
                updatedAt: meta.updatedAt || now,
                version: meta.version || 1,
                hash: meta.hash,
                syncState: 'stub',
              },
              acl: this.ctx.auth.getDefaultAcl(principal, parentId),
            };
          }

          let existingSize = 0;
          if (existingId !== undefined && existingId !== null) {
            const existingNode = this.ctx.nodeStore.getNode(existingId)!;
            existingSize = existingNode.meta.syncState === 'stub' ? 0 : existingNode.meta.size || 0;
          }
          const newSize = 0; // スタブは実体を持たないため容量は0
          const sizeDelta = newSize - existingSize;

          this.checkQuota(sizeDelta, false); // スタブはシステムファイルではない

          const tx = this.createTransaction(principal);
          tx.put(node);
          await tx.commit();

          // 実体はノードを stub にした**あと**で捨てる。handle を持つプロセスが居れば ContentStore が後回しにする（T-0791）
          if (previousRef) await this.ctx.contentStore.delete(previousRef);

          return `Stub created at ${normPath}`;
        }),
      );

      if (shouldRetry) continue;
      return res!;
    }
  }
}

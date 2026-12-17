/**
 * src/core/vfs/operations/TransferOps.ts
 * Itera OS VFS v2: File/Directory Move, Copy, and Delete Operations
 */

import { BaseOperation } from './BaseOperation';
import type {
  ContentRef,
  Principal,
  VfsNode,
  DeleteOptions,
  RenameOptions,
  CopyOptions,
  RestoreOptions,
} from '../types';
import { VfsError } from '../VfsError';
import { contentKey } from '../ContentStore';

export class DeleteFileOp extends BaseOperation<{ path: string; opts: DeleteOptions }, string> {
  async execute(principal: Principal, args: { path: string; opts: DeleteOptions }): Promise<string> {
    const { path, opts } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);
    const isPermanent =
      opts.permanent ||
      normPath === 'trash' ||
      normPath.startsWith('trash/') ||
      normPath.startsWith('system/temp/') ||
      normPath.startsWith('system/logs/');

    if (!isPermanent) {
      await this.ctx.vfs._hydrateIfNeeded(principal, normPath, 'trash');
    }

    while (true) {
      let shouldRetry = false;
      let trashDirId: string | null = null;
      if (!isPermanent) trashDirId = await this.ensureDir(principal, 'trash');

      const res = await this.ctx.lockManager.acquire(normPath, async () => {
        if (!isPermanent && trashDirId !== null && !this.ctx.nodeStore.getNode(trashDirId)) {
          shouldRetry = true;
          return null;
        }

        const id = this.ctx.pathResolver.getIdByPath(normPath);
        if (id === undefined) throw new VfsError('ENOENT', `Not found: ${normPath}`);
        if (id === null) throw new VfsError('EINVAL', `Cannot delete root directory.`);

        this.ctx.auth.checkNodePermission(principal, id, 'write');
        const node = this.ctx.nodeStore.getNode(id)!;
        if (node.parentId !== null) this.ctx.auth.checkNodePermission(principal, node.parentId, 'write');

        const tx = this.createTransaction(principal);

        if (isPermanent) {
          await this._deleteRecursive(principal, id, tx);
          await tx.commit();
          return `Permanently deleted: ${normPath}`;
        } else {
          const timestamp = Date.now();
          const newName = `${timestamp}_${node.name}`;
          const updatedNode: VfsNode = {
            ...node,
            name: newName,
            parentId: trashDirId!,
            flags: { ...node.flags, isTrashed: true },
            // 元の場所を控える（T-0470）。「元に戻す」（RestoreOp）がここへ戻す
            meta: { ...node.meta, deletedAt: timestamp, trashedFrom: normPath, version: node.meta.version + 1 },
          };
          tx.put(updatedNode);
          await tx.commit();
          return `Moved to trash: ${normPath}`;
        }
      });

      if (shouldRetry) continue;
      return res!;
    }
  }

  private async _deleteRecursive(principal: Principal, nodeId: string, tx: any): Promise<void> {
    const node = this.ctx.nodeStore.getNode(nodeId);
    if (!node) return;

    this.ctx.auth.checkNodePermission(principal, nodeId, 'write');

    if (node.kind === 'directory') {
      const children = this.ctx.nodeStore.getChildren(nodeId);
      for (const child of children) {
        await this._deleteRecursive(principal, child.id, tx);
      }
    } else {
      if (node.contentRef) await this.ctx.contentStore.delete(node.contentRef);
    }
    tx.delete(nodeId);
  }
}

export class RenameOp extends BaseOperation<{ oldPath: string; newPath: string; opts: RenameOptions }, string> {
  async execute(
    principal: Principal,
    args: { oldPath: string; newPath: string; opts: RenameOptions },
  ): Promise<string> {
    const { oldPath, newPath } = args;
    const normOld = this.ctx.pathResolver.normalizePath(oldPath);
    const normNew = this.ctx.pathResolver.normalizePath(newPath);

    if (!normOld) throw new VfsError('EINVAL', 'Cannot rename root.');
    if (!normNew) throw new VfsError('EINVAL', 'Invalid destination path.');

    // 改名・移動だけはプロバイダに任せられる（onMove を持つとき。T-0689）
    await this.ctx.vfs._hydrateIfNeeded(principal, normOld, normNew, { delegateMove: true, origin: this.origin });

    const parts = normNew.split('/');
    const newName = parts.pop()!;
    const newParentPath = parts.join('/');

    while (true) {
      let shouldRetry = false;
      const newParentId = await this.ensureDir(principal, newParentPath);

      const res = await this.ctx.lockManager.acquireMultiple([normOld, normNew], async () => {
        if (newParentId !== null && !this.ctx.nodeStore.getNode(newParentId)) {
          shouldRetry = true;
          return null;
        }

        const oldId = this.ctx.pathResolver.getIdByPath(normOld);
        if (oldId === undefined || oldId === null)
          throw new VfsError('ENOENT', `Source not found or cannot be root: ${normOld}`);

        this.ctx.auth.checkNodePermission(principal, oldId, 'write');
        const node = this.ctx.nodeStore.getNode(oldId)!;
        if (node.parentId !== null) this.ctx.auth.checkNodePermission(principal, node.parentId, 'write');

        const newId = this.ctx.pathResolver.getIdByPath(normNew);
        if (newId !== undefined) throw new VfsError('EEXIST', `Destination already exists: ${normNew}`);
        this.ctx.auth.checkNodePermission(principal, newParentId, 'write');

        if (node.kind === 'directory') {
          let cur: string | null = newParentId;
          while (cur !== null) {
            if (cur === node.id) throw new VfsError('EINVAL', 'Cannot move a directory into its own subfolder.');
            const parentNode = this.ctx.nodeStore.getNode(cur);
            cur = parentNode ? parentNode.parentId : null;
          }
        }

        // ゴミ箱の外へ改名で出すときは印を外す（T-0470。外さないと isTrashed のまま残り、CopyOp が中身として写さない）
        const leavingTrash = node.flags.isTrashed && !normNew.startsWith('trash/') && normNew !== 'trash';
        const meta = { ...node.meta, updatedAt: Date.now(), version: node.meta.version + 1 };
        if (leavingTrash) {
          delete meta.deletedAt;
          delete meta.trashedFrom;
        }
        const updatedNode: VfsNode = {
          ...node,
          name: newName,
          parentId: newParentId,
          flags: leavingTrash ? { ...node.flags, isTrashed: false } : node.flags,
          meta,
        };

        const tx = this.createTransaction(principal);
        tx.put(updatedNode);
        await tx.commit();

        return `Moved/Renamed: ${normOld} -> ${normNew}`;
      });

      if (shouldRetry) continue;
      return res!;
    }
  }
}

/**
 * ゴミ箱から戻す（T-0470）。戻す先は opts.to か node.meta.trashedFrom（どちらも無ければ失敗 —— 古いゴミは元の場所を知らない）。
 * 親が無ければ作る。同名があれば `名前 (2).拡張子` `名前 (3).拡張子` … と避ける（消さない・上書きしない）。
 * 戻したノードは isTrashed / deletedAt / trashedFrom を外す。戻り値は戻した先のパス。
 */
export class RestoreOp extends BaseOperation<{ path: string; opts: RestoreOptions }, string> {
  async execute(principal: Principal, args: { path: string; opts: RestoreOptions }): Promise<string> {
    const { path, opts } = args;
    const normPath = this.ctx.pathResolver.normalizePath(path);
    if (!normPath.startsWith('trash/')) throw new VfsError('EINVAL', `Not in trash: ${normPath}`);

    const id = this.ctx.pathResolver.getIdByPath(normPath);
    if (id === undefined || id === null) throw new VfsError('ENOENT', `Not found: ${normPath}`);
    const node = this.ctx.nodeStore.getNode(id)!;

    const wanted = opts.to ? this.ctx.pathResolver.normalizePath(opts.to) : node.meta.trashedFrom;
    if (!wanted) throw new VfsError('EINVAL', `Original location unknown: ${normPath} (specify opts.to)`);
    if (wanted === 'trash' || wanted.startsWith('trash/'))
      throw new VfsError('EINVAL', `Cannot restore into trash: ${wanted}`);

    const target = uniquePath(wanted, (p) => this.ctx.pathResolver.getIdByPath(p) !== undefined);
    const parts = target.split('/');
    const newName = parts.pop()!;
    const newParentPath = parts.join('/');

    await this.ctx.vfs._hydrateIfNeeded(principal, normPath, target);

    while (true) {
      let shouldRetry = false;
      const newParentId = await this.ensureDir(principal, newParentPath);

      const res = await this.ctx.lockManager.acquireMultiple([normPath, target], async () => {
        if (newParentId !== null && !this.ctx.nodeStore.getNode(newParentId)) {
          shouldRetry = true;
          return null;
        }
        const curId = this.ctx.pathResolver.getIdByPath(normPath);
        if (curId === undefined || curId === null) throw new VfsError('ENOENT', `Not found: ${normPath}`);
        const cur = this.ctx.nodeStore.getNode(curId)!;
        this.ctx.auth.checkNodePermission(principal, curId, 'write');
        if (cur.parentId !== null) this.ctx.auth.checkNodePermission(principal, cur.parentId, 'write');
        if (this.ctx.pathResolver.getIdByPath(target) !== undefined)
          throw new VfsError('EEXIST', `Destination already exists: ${target}`);
        this.ctx.auth.checkNodePermission(principal, newParentId, 'write');

        const meta = { ...cur.meta, updatedAt: Date.now(), version: cur.meta.version + 1 };
        delete meta.deletedAt;
        delete meta.trashedFrom;
        const restored: VfsNode = {
          ...cur,
          name: newName,
          parentId: newParentId,
          flags: { ...cur.flags, isTrashed: false },
          meta,
        };
        const tx = this.createTransaction(principal);
        tx.put(restored);
        await tx.commit();
        return target;
      });

      if (shouldRetry) continue;
      return res!;
    }
  }
}

/** 同名があれば `名前 (2).拡張子` と番号を足して空いているパスにする（純粋。試験は RestoreOp と一緒） */
export function uniquePath(path: string, exists: (p: string) => boolean): string {
  if (!exists(path)) return path;
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; n < 10000; n++) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  throw new VfsError('EEXIST', `Cannot find a free name for: ${path}`);
}

export class CopyOp extends BaseOperation<{ srcPath: string; destPath: string; opts: CopyOptions }, string> {
  /** コピーで作るノードの数（T-0830）。copyRecursive と同じ選び方（ゴミ箱の物・読めない物はその下ごと飛ばす） */
  private countCopyNodes(principal: Principal, srcId: string): number {
    const src = this.ctx.nodeStore.getNode(srcId);
    if (!src) return 0;
    if (src.kind === 'file') return 1;
    let n = 1;
    const walk = (dirId: string) => {
      for (const child of this.ctx.nodeStore.getChildren(dirId)) {
        if (child.flags.isTrashed) continue;
        if (!this.ctx.auth.hasPermission(principal, child, 'read')) continue;
        n++;
        if (child.kind === 'directory') walk(child.id);
      }
    };
    walk(srcId);
    return n;
  }

  /**
   * 写す元の中身が手元に無かった（錠の中で、stub になっていた・鍵が無かった）ら、錠を出て、写す元の部分木を
   * 実物まで確かめて実体化してからやり直す（取れなければ ESTUB で止まり、何も写さない。T-1432）。
   */
  async execute(principal: Principal, args: { srcPath: string; destPath: string; opts: CopyOptions }): Promise<string> {
    const normSrc = this.ctx.pathResolver.normalizePath(args.srcPath);
    const normDest = this.ctx.pathResolver.normalizePath(args.destPath);
    return this.retryWithContent(
      () => this.copyOnce(principal, args),
      () => this.ctx.vfs._hydrateIfNeeded(principal, normSrc, normDest, { verify: true }),
    );
  }

  private async copyOnce(
    principal: Principal,
    args: { srcPath: string; destPath: string; opts: CopyOptions },
  ): Promise<string> {
    const { srcPath, destPath } = args;
    const normSrc = this.ctx.pathResolver.normalizePath(srcPath);
    const normDest = this.ctx.pathResolver.normalizePath(destPath);

    await this.ctx.vfs._hydrateIfNeeded(principal, normSrc, normDest);

    const parts = normDest.split('/');
    const newName = parts.pop()!;
    const destParentPath = parts.join('/');

    // 作る数の全部（写す物＋無い親フォルダ）を、1 つも作る前に数える（T-0830。バイトの totalSizeDelta と同じ形）
    const srcIdBefore = this.ctx.pathResolver.getIdByPath(normSrc);
    if (srcIdBefore && this.ctx.pathResolver.getIdByPath(normDest) === undefined) {
      this.checkNodeLimit(
        principal,
        this.countMissingNodes(destParentPath) + this.countCopyNodes(principal, srcIdBefore),
      );
    }

    while (true) {
      let shouldRetry = false;
      const destParentId = await this.ensureDir(principal, destParentPath, true);

      const res = await this.ctx.lockManager.acquireMultiple([normSrc, normDest], () =>
        this.withNodeReservation(principal, async (reserveNodes) => {
          if (destParentId !== null && !this.ctx.nodeStore.getNode(destParentId)) {
            shouldRetry = true;
            return null;
          }

          const srcId = this.ctx.pathResolver.getIdByPath(normSrc);
          if (srcId === undefined || srcId === null)
            throw new VfsError('ENOENT', `Source not found or cannot be root: ${normSrc}`);

          this.ctx.auth.checkNodePermission(principal, srcId, 'read');

          const destId = this.ctx.pathResolver.getIdByPath(normDest);
          if (destId !== undefined) throw new VfsError('EEXIST', `Destination already exists: ${normDest}`);

          this.ctx.auth.checkNodePermission(principal, destParentId, 'write');
          const srcNode = this.ctx.nodeStore.getNode(srcId)!;

          const tx = this.createTransaction(principal);

          if (srcNode.kind === 'file') {
            const sizeDelta = srcNode.meta.syncState === 'stub' ? 0 : srcNode.meta.size || 0;
            this.checkQuota(sizeDelta, srcNode.flags.isSystem);
            reserveNodes(1);

            const blob = await this.openHeld(
              srcNode,
              normSrc,
              (ref) => this.ctx.contentStore.readBlob(ref),
              () => {
                throw new Error('Source file has no content.');
              },
            );

            const newNode: VfsNode = {
              id: this.generateId(),
              name: newName,
              parentId: destParentId,
              kind: 'file',
              flags: { isSystem: srcNode.flags.isSystem, isTrashed: false },
              meta: {
                size: blob.size,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                version: 1,
                hash: srcNode.meta.hash,
              },
              acl: this.ctx.auth.getDefaultAcl(principal, destParentId),
            };
            newNode.contentRef = await this.ctx.contentStore.write(contentKey(newNode.id, newNode.meta.version), blob);
            tx.put(newNode);
            await tx.commit();
            return `Copied file: ${normSrc} -> ${normDest}`;
          } else {
            let count = 0;
            let totalSizeDelta = 0;

            const calculateTotalSize = (dirId: string) => {
              const children = this.ctx.nodeStore.getChildren(dirId);
              for (const child of children) {
                if (child.flags.isTrashed) continue;
                if (!this.ctx.auth.hasPermission(principal, child, 'read')) continue;
                if (child.kind === 'file') {
                  if (child.meta.syncState !== 'stub') {
                    totalSizeDelta += child.meta.size || 0;
                  }
                } else {
                  calculateTotalSize(child.id);
                }
              }
            };
            calculateTotalSize(srcId);
            this.checkQuota(totalSizeDelta, srcNode.flags.isSystem);
            // 写すノードの全部（根のフォルダ＋中身）を、1 つも作る前に（T-0830）
            reserveNodes(this.countCopyNodes(principal, srcId));

            // 行き先へ書いた鍵。途中で止まったら消す（ノードはまだ無いので、残すと fsck が .lost+found に救出してしまう）
            const written: ContentRef[] = [];

            const copyRecursive = async (sourceDirId: string, currentDestParentId: string | null) => {
              const children = this.ctx.nodeStore.getChildren(sourceDirId);
              for (const child of children) {
                if (child.flags.isTrashed) continue;
                if (!this.ctx.auth.hasPermission(principal, child, 'read')) continue;

                const newId = this.generateId();
                const newNode: VfsNode = {
                  id: newId,
                  name: child.name,
                  parentId: currentDestParentId,
                  kind: child.kind,
                  flags: { ...child.flags },
                  meta: { ...child.meta, createdAt: Date.now(), updatedAt: Date.now(), version: 1 },
                  acl: this.ctx.auth.getDefaultAcl(principal, currentDestParentId),
                };

                if (child.kind === 'file') {
                  const blob = await this.openHeld<Blob | null>(
                    child,
                    this.ctx.pathResolver.getPathById(child.id),
                    (ref) => this.ctx.contentStore.readBlob(ref),
                    () => null,
                  );
                  if (blob) {
                    newNode.contentRef = await this.ctx.contentStore.write(
                      contentKey(newId, newNode.meta.version),
                      blob,
                    );
                    written.push(newNode.contentRef);
                  }
                  tx.put(newNode);
                  count++;
                } else {
                  tx.put(newNode);
                  await copyRecursive(child.id, newId);
                }
              }
            };

            const rootNewId = this.generateId();
            const rootNewNode: VfsNode = {
              id: rootNewId,
              name: newName,
              parentId: destParentId,
              kind: 'directory',
              flags: { isSystem: srcNode.flags.isSystem, isTrashed: false },
              meta: { size: 0, createdAt: Date.now(), updatedAt: Date.now(), version: 1 },
              acl: this.ctx.auth.getDefaultAcl(principal, destParentId),
            };
            tx.put(rootNewNode);

            try {
              await copyRecursive(srcId, rootNewId);
              await tx.commit();
            } catch (e) {
              for (const ref of written) await this.ctx.contentStore.delete(ref).catch(() => {});
              throw e;
            }
            return `Copied directory: ${normSrc} -> ${normDest} (${count} files)`;
          }
        }),
      );

      if (shouldRetry) continue;
      return res!;
    }
  }
}

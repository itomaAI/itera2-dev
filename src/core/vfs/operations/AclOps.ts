/**
 * src/core/vfs/operations/AclOps.ts
 * Itera OS VFS v2: ACL Operations
 */

import { BaseOperation } from './BaseOperation';
import type { Principal, AccessControlList } from '../types';
import { VfsError } from '../VfsError';
import { sameJson } from '../sameJson';

export class SetAclOp extends BaseOperation<{ path: string; acl: AccessControlList }, void> {
  async execute(principal: Principal, args: { path: string; acl: AccessControlList }): Promise<void> {
    const normPath = this.ctx.pathResolver.normalizePath(args.path);

    return this.ctx.lockManager.acquire(normPath, async () => {
      const id = this.ctx.pathResolver.getIdByPath(normPath);
      if (!id) throw new VfsError('ENOENT', `Not found: ${normPath}`);

      this.ctx.auth.checkNodePermission(principal, id, 'manage');
      const node = this.ctx.nodeStore.getNode(id)!;
      // 同じ ACL なら書かない（T-1433。下の SetAclRecursiveOp と同じ）
      if (sameJson(node.acl, args.acl)) return;

      const updatedNode = { ...node, acl: JSON.parse(JSON.stringify(args.acl)) };

      const tx = this.createTransaction(principal);
      tx.put(updatedNode);
      await tx.commit();
    });
  }
}

/**
 * 部分木に ACL を当てる。**書くのは、ACL が違うノードだけ**（T-1433）。
 *
 * 前は、部分木の全ノードを、手元の写しの ACL だけ差し替えて無条件に書いていた。同じ ACL を当て直すたびに（起動のたびの
 * 領域の ACL・デーモンが自分の置き場に当てる ACL）、全ノードの記録を「読み込んだ時点の写し」で書き戻すことになり、
 * その写しが古いと（同じ端末で 2 つの OS が重なる間）、ほかの書き手が進めた記録を巻き戻す。
 *
 * `except` は、歩かない部分木（根も中も）。領域の ACL が、後で別の ACL を当てる内側の領域を除くのに使う。
 */
export class SetAclRecursiveOp extends BaseOperation<
  { path: string; acl: AccessControlList; except?: readonly string[] },
  void
> {
  async execute(
    principal: Principal,
    args: { path: string; acl: AccessControlList; except?: readonly string[] },
  ): Promise<void> {
    const normPath = this.ctx.pathResolver.normalizePath(args.path);

    return this.ctx.lockManager.acquire(normPath, async () => {
      const id = this.ctx.pathResolver.getIdByPath(normPath);
      if (!id) throw new VfsError('ENOENT', `Not found: ${normPath}`);

      this.ctx.auth.checkNodePermission(principal, id, 'manage');

      const tx = this.createTransaction(principal);

      const except = new Set((args.except ?? []).map((p) => this.ctx.pathResolver.normalizePath(p)));

      const applyAcl = (nodeId: string, nodePath: string) => {
        if (except.has(nodePath)) return;
        const node = this.ctx.nodeStore.getNode(nodeId);
        if (!node) return;

        if (!sameJson(node.acl, args.acl)) {
          tx.put({ ...node, acl: JSON.parse(JSON.stringify(args.acl)) });
        }

        if (node.kind === 'directory') {
          const children = this.ctx.nodeStore.getChildren(nodeId);
          for (const child of children) {
            applyAcl(child.id, nodePath === '' ? child.name : `${nodePath}/${child.name}`);
          }
        }
      };

      applyAcl(id, normPath);
      await tx.commit();
    });
  }
}

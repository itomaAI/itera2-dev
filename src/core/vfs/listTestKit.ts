/**
 * src/core/vfs/listTestKit.ts
 * 列挙の試験の道具（T-1389）: パス → 仕様 から、IndexedDB の無い VfsService を起こす
 */

import { VfsService } from './VfsService';
import { PathResolver } from './PathResolver';
import { VfsEventBus } from './VfsEventBus';
import type { VfsNode, AccessControlList } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export class MemoryNodeStore {
  memoryMap = new Map<string, VfsNode>();
  childrenIndex = new Map<string | null, Map<string, string>>();
  getNode(id: string) {
    return this.memoryMap.get(id);
  }
  getChildId(parentId: string | null, name: string) {
    return this.childrenIndex.get(parentId)?.get(name);
  }
  getChildren(parentId: string | null) {
    return [...(this.childrenIndex.get(parentId)?.values() || [])].map((id) => this.memoryMap.get(id)!).filter(Boolean);
  }
  getAllNodes() {
    return this.memoryMap.values();
  }
  add(node: VfsNode) {
    this.memoryMap.set(node.id, node);
    if (!this.childrenIndex.has(node.parentId)) this.childrenIndex.set(node.parentId, new Map());
    this.childrenIndex.get(node.parentId)!.set(node.name, node.id);
  }
}

export const OPEN_ACL = (): AccessControlList => ({
  owner: { type: 'system', id: 'kernel' },
  rules: [{ principal: { type: 'any', id: '*' }, permissions: ['read', 'write'] }],
});
export const CLOSED_ACL = (): AccessControlList => ({ owner: { type: 'system', id: 'kernel' }, rules: [] });

export type Spec = {
  kind?: 'file' | 'directory';
  hidden?: boolean;
  closed?: boolean;
  meta?: Partial<VfsNode['meta']>;
};

/** パス → 仕様 から木を作る。親フォルダは自動で作る。id はパスと関係の無い連番 */
export function buildVfs(entries: Record<string, Spec>) {
  const store = new MemoryNodeStore();
  const ids = new Map<string, string>();
  let n = 0;
  const ensure = (path: string, spec: Spec = {}): string => {
    if (ids.has(path)) return ids.get(path)!;
    const slash = path.lastIndexOf('/');
    const parentPath = slash < 0 ? '' : path.slice(0, slash);
    const parentId = parentPath === '' ? null : ensure(parentPath, { kind: 'directory' });
    const id = `n${String(++n).padStart(6, '0')}`;
    const kind = spec.kind ?? 'file';
    store.add({
      id,
      name: path.slice(slash + 1),
      parentId,
      kind,
      flags: { isSystem: false, isTrashed: false, ...(spec.hidden ? { isHidden: true } : {}) },
      meta: {
        size: kind === 'file' ? 10 + n : 0,
        createdAt: 1000 + n,
        updatedAt: 2000 + n,
        version: n,
        ...(kind === 'file' ? { mimeType: 'text/markdown', hash: `h${n}` } : {}),
        ...spec.meta,
      },
      acl: spec.closed ? CLOSED_ACL() : OPEN_ACL(),
    });
    ids.set(path, id);
    return id;
  };
  for (const [p, s] of Object.entries(entries)) if (s.kind === 'directory') ensure(p, s);
  for (const [p, s] of Object.entries(entries)) ensure(p, s);
  const vfs = new VfsService(store as any, {} as any, new PathResolver(store as any), new VfsEventBus());
  return { vfs, store, ids };
}

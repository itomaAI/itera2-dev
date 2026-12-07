import { describe, it, expect } from 'vitest';
import { VfsService } from './VfsService';
import { PathResolver } from './PathResolver';
import { VfsAuth } from './VfsAuth';
import { ProviderManager } from './ProviderManager';
import { VfsEventBus } from './VfsEventBus';
import type { TreeNode, VfsNode } from './types';

/**
 * src/core/vfs/VfsServiceTreeLevel.test.ts
 * getTreeLevel(): 1 つのフォルダの直下だけを返す口（T-1387）
 *
 * エクスプローラの木は「祖先が全部開いているノードだけ」を行にし、1 段の中身は見せるその時にここへ訊く。
 * 守るのは、答えが getTree の同じ場所と食い違わないこと（権限・同期の印・並び・隠しノード）。
 * 食い違うと、開いたフォルダの中身が起動直後の描画と再描画とで変わって見える。
 */

const USER = { type: 'user', id: 'local_user' } as any;
const SYSTEM = { type: 'system', id: 'kernel' } as any;

const readable = { owner: { type: 'user', id: 'local_user' }, rules: [] };
const unreadable = { owner: { type: 'system', id: 'kernel' }, rules: [] };

type Spec = { path: string; kind?: 'file' | 'directory'; acl?: any; hidden?: boolean };

/** パスの列から NodeStore の代わりを組む（id はパスそのもの） */
function makeStore(specs: Spec[]) {
  const nodes = new Map<string, VfsNode>();
  const children = new Map<string | null, Map<string, string>>();
  for (const s of specs) {
    const parts = s.path.split('/');
    const name = parts.pop()!;
    const parentId = parts.length ? parts.join('/') : null;
    nodes.set(s.path, {
      id: s.path,
      name,
      parentId,
      kind: s.kind || 'directory',
      flags: { isSystem: false, isTrashed: false, ...(s.hidden ? { isHidden: true } : {}) },
      meta: { size: 0, createdAt: 0, updatedAt: 0, version: 1 } as any,
      acl: s.acl || readable,
    });
    if (!children.has(parentId)) children.set(parentId, new Map());
    children.get(parentId)!.set(name, s.path);
  }
  return {
    getNode: (id: string) => nodes.get(id),
    getChildId: (parentId: string | null, name: string) => children.get(parentId)?.get(name),
    getChildren: (parentId: string | null) =>
      Array.from(children.get(parentId)?.values() || []).map((id) => nodes.get(id)!),
  };
}

function makeService(specs: Spec[], mounts: Array<{ path: string; pid: string }> = []) {
  const nodeStore: any = makeStore(specs);
  const pathResolver = new PathResolver(nodeStore);
  const processes = { isReachable: () => true, notify: () => {}, request: async () => true };
  const providerManager = new ProviderManager(new VfsEventBus(), processes as any, pathResolver);
  for (const m of mounts) providerManager.registerProvider(m.path, m.pid);

  const svc: any = Object.create(VfsService.prototype);
  svc.nodeStore = nodeStore;
  svc.pathResolver = pathResolver;
  svc.auth = new VfsAuth(nodeStore);
  svc.providerManager = providerManager;
  return svc as VfsService;
}

const paths = (nodes: TreeNode[]) => nodes.map((n) => n.path);

/** getTree の答えを path → その直下 に引けるようにする（'' は最上位） */
function levelsOf(tree: TreeNode[]) {
  const acc: Record<string, TreeNode[]> = { '': tree };
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.kind === 'directory') {
        acc[n.path] = n.children || [];
        walk(n.children || []);
      }
    }
  };
  walk(tree);
  return acc;
}

const shape = (n: TreeNode) => ({
  id: n.id,
  name: n.name,
  path: n.path,
  kind: n.kind,
  isMountPoint: !!n.isMountPoint,
  isVirtual: !!n.isVirtual,
});

const BASE: Spec[] = [
  { path: 'data' },
  { path: 'data/b.md', kind: 'file' },
  { path: 'data/a' },
  { path: 'data/a/x.txt', kind: 'file' },
  { path: 'data/c' },
  { path: 'memory' },
  { path: 'README.md', kind: 'file' },
];

describe('VfsService.getTreeLevel', () => {
  it("最上位（path === ''）は最上位のノードだけ。children を付けない", () => {
    const svc = makeService(BASE);
    const level = svc.getTreeLevel(USER, '');
    expect(paths(level)).toEqual(['data', 'memory', 'README.md']);
    for (const n of level) expect(n.children).toBeUndefined();
  });

  it('フォルダを指すと直下だけ（孫は含めない）。並びは getTree と同じ（ディレクトリが先・名前順）', () => {
    const svc = makeService(BASE);
    const level = svc.getTreeLevel(USER, 'data');
    expect(paths(level)).toEqual(['data/a', 'data/c', 'data/b.md']);
    for (const n of level) expect(n.children).toBeUndefined();
  });

  it('パスは正規化して訊く（前後の / を許す）', () => {
    const svc = makeService(BASE);
    expect(paths(svc.getTreeLevel(USER, '/data/'))).toEqual(['data/a', 'data/c', 'data/b.md']);
  });

  it('無いパスは空（投げない）', () => {
    const svc = makeService(BASE);
    expect(svc.getTreeLevel(USER, 'nope')).toEqual([]);
    expect(svc.getTreeLevel(USER, 'data/nope/deeper')).toEqual([]);
  });

  it('ファイルを指すと空', () => {
    const svc = makeService(BASE);
    expect(svc.getTreeLevel(USER, 'data/b.md')).toEqual([]);
  });

  it('読めないノードは返さない', () => {
    const svc = makeService([...BASE, { path: 'data/secret', acl: unreadable }]);
    expect(paths(svc.getTreeLevel(USER, 'data'))).not.toContain('data/secret');
    // system は全部読める（_filterTreeByPermission と同じ）
    expect(paths(svc.getTreeLevel(SYSTEM, 'data'))).toContain('data/secret');
  });

  it('訊かれたフォルダ自身、または祖先が読めなければ空（getTree は部分木ごと落とす）', () => {
    const svc = makeService([
      { path: 'locked', acl: unreadable },
      { path: 'locked/inner' },
      { path: 'locked/inner/f.txt', kind: 'file' },
    ]);
    expect(svc.getTreeLevel(USER, 'locked')).toEqual([]);
    expect(svc.getTreeLevel(USER, 'locked/inner')).toEqual([]);
    expect(paths(svc.getTreeLevel(SYSTEM, 'locked/inner'))).toEqual(['locked/inner/f.txt']);
  });

  it('ルート以外のマウント: 地点に isMountPoint と isVirtual、配下に isVirtual。手前には付けない', () => {
    const M = 'local/yachiyo/ws_itera';
    const svc = makeService(
      [
        { path: 'local' },
        { path: 'local/yachiyo' },
        { path: M },
        { path: `${M}/src` },
        { path: `${M}/a.ts`, kind: 'file' },
      ],
      [{ path: M, pid: 'local_bridge' }],
    );
    const [yachiyo] = svc.getTreeLevel(USER, 'local');
    expect(yachiyo.isVirtual).toBeFalsy();
    const [ws] = svc.getTreeLevel(USER, 'local/yachiyo');
    expect(ws.isMountPoint).toBe(true);
    expect(ws.isVirtual).toBe(true);
    const inner = svc.getTreeLevel(USER, M);
    expect(inner.map((n) => [n.path, !!n.isVirtual, !!n.isMountPoint])).toEqual([
      [`${M}/src`, true, false],
      [`${M}/a.ts`, true, false],
    ]);
  });

  it('ルートマウントだけなら印は付けない（isMountPoint も付かない: 地点はノードではない）', () => {
    const svc = makeService(BASE, [{ path: '', pid: 'gdrive_sync_daemon' }]);
    for (const p of ['', 'data', 'data/a']) {
      for (const n of svc.getTreeLevel(USER, p)) {
        expect(n.isVirtual, n.path).toBeFalsy();
        expect(n.isMountPoint, n.path).toBeFalsy();
      }
    }
  });

  it('隠しノードは getTree と同じく落とさない', () => {
    const svc = makeService([...BASE, { path: 'data/.hidden', hidden: true }]);
    expect(paths(svc.getTreeLevel(USER, 'data'))).toContain('data/.hidden');
  });

  it('どの場所でも getTree の同じ場所の答えと一致する（権限・マウント・隠しノードの混ざった木）', () => {
    const M = 'local/yachiyo/ws_itera';
    const specs: Spec[] = [
      ...BASE,
      { path: 'data/secret', acl: unreadable },
      { path: 'data/secret/s.txt', kind: 'file' },
      { path: 'data/.hidden', hidden: true },
      { path: 'drive' },
      { path: 'drive/photos' },
      { path: 'drive/photos/p.png', kind: 'file' },
      { path: 'local' },
      { path: 'local/yachiyo' },
      { path: M },
      { path: `${M}/src` },
      { path: `${M}/src/deep` },
      { path: `${M}/src/deep/z.ts`, kind: 'file' },
      { path: `${M}/a.ts`, kind: 'file' },
    ];
    const mounts = [
      { path: '', pid: 'gdrive_sync_daemon' },
      { path: 'drive', pid: 'drive_sync' },
      { path: M, pid: 'local_bridge' },
    ];
    for (const who of [USER, SYSTEM]) {
      const svc = makeService(specs, mounts);
      const levels = levelsOf(svc.getTree(who));
      expect(Object.keys(levels).length).toBeGreaterThan(8);
      for (const [p, expected] of Object.entries(levels)) {
        expect(svc.getTreeLevel(who, p).map(shape), `${who.type}:${p}`).toEqual(expected.map(shape));
      }
    }
  });
});

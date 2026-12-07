/**
 * src/core/vfs/VfsServiceList.test.ts
 * いまの listFiles の挙動を固定する（T-1389 区切り 1）
 *
 * 作り（パスの作り方・写し方・並べ替え）を軽くしても、外から見える物は 1 つも変えない —— その約束をここで守る。
 *   並び            … 全体を String#localeCompare（既定のロケール）で並べた列と同じ
 *   detail の欄     … 13 欄（mimeType・hash・syncState は値が無くても鍵が在る）。ゴミ箱の 2 欄・管轄の印は付かない
 *   権限            … 読めない物は返さず、読めないフォルダの下は歩かない。根が読めなければ EACCES
 *   隠し            … flags.isHidden は常に飛ばす。ignoreHidden は名前が '.' で始まる物（とその下）も飛ばす
 *   recursive       … 無ければ直下だけ
 *   ファイルを指す  … そのファイル 1 件（detail なら stat() と同じ物）
 *   無いパス        … ENOENT
 *   写し            … 返した flags・acl を書き換えても索引の中身は変わらない
 */

import { describe, it, expect } from 'vitest';
import { VfsService } from './VfsService';
import { PathResolver } from './PathResolver';
import { VfsEventBus } from './VfsEventBus';
import { SYSTEM_PRINCIPAL, USER_PRINCIPAL, type VfsNode, type VfsStat, type AccessControlList } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

class MemoryNodeStore {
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

const OPEN_ACL = (): AccessControlList => ({
  owner: { type: 'system', id: 'kernel' },
  rules: [{ principal: { type: 'any', id: '*' }, permissions: ['read', 'write'] }],
});
const CLOSED_ACL = (): AccessControlList => ({ owner: { type: 'system', id: 'kernel' }, rules: [] });

type Spec = {
  kind?: 'file' | 'directory';
  hidden?: boolean;
  closed?: boolean;
  meta?: Partial<VfsNode['meta']>;
};

/** パス → 仕様 から木を作る。親フォルダは自動で作る。id はパスと関係の無い連番（パスを id から作っていないことを確かめるため） */
function build(entries: Record<string, Spec>) {
  const store = new MemoryNodeStore();
  const ids = new Map<string, string>();
  let n = 0;
  const ensure = (path: string, spec: Spec = {}): string => {
    if (ids.has(path)) return ids.get(path)!;
    const slash = path.lastIndexOf('/');
    const parentPath = slash < 0 ? '' : path.slice(0, slash);
    const parentId = parentPath === '' ? null : ensure(parentPath, { kind: 'directory' });
    const id = `n${String(++n).padStart(3, '0')}`;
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
  // 明示されたフォルダを先に（ensure の自動作成で仕様が落ちないように）
  for (const [p, s] of Object.entries(entries)) if (s.kind === 'directory') ensure(p, s);
  for (const [p, s] of Object.entries(entries)) ensure(p, s);
  const vfs = new VfsService(store as any, {} as any, new PathResolver(store as any), new VfsEventBus());
  return { vfs, store, ids };
}

const byLocale = (paths: string[]) => [...paths].sort((a, b) => a.localeCompare(b));
const pathsOf = (r: (string | VfsStat)[]) => r.map((x) => (typeof x === 'string' ? x : x.path));

/** 並びを試す名前: 大文字小文字・数字・記号・日本語・区切りをまたぐ名前。挿入の順はわざと崩す */
const ORDER_NAMES = [
  'zeta.md',
  'B.md',
  'a.md',
  'A.md',
  'a-b.md',
  'a.b',
  'ab',
  '10.md',
  '2.md',
  '_under.md',
  '#hash.md',
  '~tilde.md',
  'é.md',
  'e.md',
  'ü.md',
  '日本語.md',
  'あ.md',
  'ア.md',
  '漢字',
  'Z',
  'a b.md',
];

function orderTree() {
  const entries: Record<string, Spec> = {};
  for (const name of ORDER_NAMES) entries[`d/${name}`] = {};
  // a/b（フォルダ a の下）と a-b・a.b が並ぶ
  entries['d/a'] = { kind: 'directory' };
  entries['d/a/b'] = {};
  entries['d/a/B.md'] = {};
  entries['d/a-b/x.md'] = {};
  entries['top.md'] = {};
  return entries;
}

describe('VfsService.listFiles: 並び', () => {
  it('recursive の結果は、全パスを localeCompare で並べた列と同じ', () => {
    const entries = orderTree();
    const { vfs } = build(entries);
    const r = vfs.listFiles(USER_PRINCIPAL, { path: '', recursive: true }) as string[];
    const all = new Set<string>();
    for (const p of Object.keys(entries)) {
      const parts = p.split('/');
      for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join('/'));
    }
    expect(r).toEqual(byLocale([...all]));
    expect(r.length).toBe(all.size);
  });

  it('detail でも同じ並び（path で比べる）', () => {
    const { vfs } = build(orderTree());
    const plain = vfs.listFiles(USER_PRINCIPAL, { path: 'd', recursive: true }) as string[];
    const detail = vfs.listFiles(USER_PRINCIPAL, { path: 'd', recursive: true, detail: true }) as VfsStat[];
    expect(pathsOf(detail)).toEqual(plain);
    expect(plain).toEqual(byLocale(plain));
  });

  it('recursive なしは直下だけ、同じ規則で並ぶ', () => {
    const { vfs } = build(orderTree());
    const r = vfs.listFiles(USER_PRINCIPAL, { path: 'd' }) as string[];
    const expected = byLocale([...ORDER_NAMES, 'a', 'a-b'].map((n) => `d/${n}`));
    expect(r).toEqual(expected);
  });

  it('パスの書き方（先頭・末尾の /、. と ..）は正規化される。path 省略は根', () => {
    const { vfs } = build(orderTree());
    const base = vfs.listFiles(USER_PRINCIPAL, { path: 'd', recursive: true });
    expect(vfs.listFiles(USER_PRINCIPAL, { path: '/d/', recursive: true })).toEqual(base);
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'd/./a/..', recursive: true })).toEqual(base);
    expect(vfs.listFiles(USER_PRINCIPAL, { recursive: true })).toEqual(
      vfs.listFiles(USER_PRINCIPAL, { path: '', recursive: true }),
    );
    expect(vfs.listFiles(USER_PRINCIPAL)).toEqual(['d', 'top.md']);
  });
});

describe('VfsService.listFiles: detail の欄', () => {
  const KEYS = [
    'acl',
    'createdAt',
    'flags',
    'hash',
    'id',
    'kind',
    'mimeType',
    'name',
    'path',
    'size',
    'syncState',
    'updatedAt',
    'version',
  ];

  it('13 欄。値は索引のノードと同じ（値の無い mimeType・hash・syncState も鍵は在る）', () => {
    const { vfs, store, ids } = build({
      'p/f.md': { meta: { syncState: 'stub' } },
      'p/sub': { kind: 'directory' },
    });
    const r = vfs.listFiles(USER_PRINCIPAL, { path: 'p', detail: true }) as VfsStat[];
    expect(r.map((s) => s.path)).toEqual(['p/f.md', 'p/sub']);
    for (const s of r) expect(Object.keys(s).sort()).toEqual(KEYS);

    const f = store.getNode(ids.get('p/f.md')!)!;
    expect(r[0]).toEqual({
      id: f.id,
      path: 'p/f.md',
      name: 'f.md',
      kind: 'file',
      size: f.meta.size,
      createdAt: f.meta.createdAt,
      updatedAt: f.meta.updatedAt,
      mimeType: 'text/markdown',
      version: f.meta.version,
      hash: f.meta.hash,
      syncState: 'stub',
      flags: { isSystem: false, isTrashed: false },
      acl: OPEN_ACL(),
    });
    const d = store.getNode(ids.get('p/sub')!)!;
    expect(r[1].kind).toBe('directory');
    expect(r[1].id).toBe(d.id);
    expect(r[1].mimeType).toBeUndefined();
    expect(r[1].hash).toBeUndefined();
    expect(r[1].syncState).toBeUndefined();
  });

  it('列挙の項目には deletedAt・trashedFrom・isMountPoint・syncProvider が付かない（stat() とは違う）', () => {
    const { vfs } = build({ 'trash/1_x.md': { meta: { deletedAt: 1, trashedFrom: 'data/x.md' } } });
    vfs.setProviderManager({
      isMountPoint: () => true,
      findProviderForPath: () => ({ mountPath: '', pid: 'p' }),
      isProviderAlive: () => true,
    } as any);
    const [s] = vfs.listFiles(USER_PRINCIPAL, { path: 'trash', detail: true }) as VfsStat[];
    expect(Object.keys(s).sort()).toEqual(KEYS);
  });

  it('flags の欄は索引のとおり（isReadonly・isHidden を持つ物はそのまま写る）', () => {
    const { vfs, store, ids } = build({ 'p/r.md': {} });
    store.getNode(ids.get('p/r.md')!)!.flags.isReadonly = true;
    const [s] = vfs.listFiles(USER_PRINCIPAL, { path: 'p', detail: true }) as VfsStat[];
    expect(s.flags).toEqual({ isSystem: false, isTrashed: false, isReadonly: true });
  });
});

describe('VfsService.listFiles: 権限', () => {
  const tree = () =>
    build({
      'w/open.md': {},
      'w/closed.md': { closed: true },
      'w/locked': { kind: 'directory', closed: true },
      'w/locked/inside.md': {},
      'w/locked/deeper/x.md': {},
      'w/free/y.md': {},
    });

  it('読めないファイルは返さず、読めないフォルダは自身も下も返さない', () => {
    const { vfs } = tree();
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'w', recursive: true })).toEqual([
      'w/free',
      'w/free/y.md',
      'w/open.md',
    ]);
    expect(pathsOf(vfs.listFiles(USER_PRINCIPAL, { path: 'w', recursive: true, detail: true }))).toEqual([
      'w/free',
      'w/free/y.md',
      'w/open.md',
    ]);
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'w' })).toEqual(['w/free', 'w/open.md']);
  });

  it('system には全部が見える', () => {
    const { vfs } = tree();
    expect(vfs.listFiles(SYSTEM_PRINCIPAL, { path: 'w', recursive: true })).toEqual(
      byLocale([
        'w/open.md',
        'w/closed.md',
        'w/locked',
        'w/locked/inside.md',
        'w/locked/deeper',
        'w/locked/deeper/x.md',
        'w/free',
        'w/free/y.md',
      ]),
    );
  });

  it('根が読めないフォルダ／ファイルなら EACCES', () => {
    const { vfs } = tree();
    expect(() => vfs.listFiles(USER_PRINCIPAL, { path: 'w/locked' })).toThrow(
      expect.objectContaining({ code: 'EACCES' }),
    );
    expect(() => vfs.listFiles(USER_PRINCIPAL, { path: 'w/closed.md' })).toThrow(
      expect.objectContaining({ code: 'EACCES' }),
    );
  });
});

describe('VfsService.listFiles: 隠し', () => {
  const tree = () =>
    build({
      'h/visible.md': {},
      'h/flagged.md': { hidden: true },
      'h/flaggedDir': { kind: 'directory', hidden: true },
      'h/flaggedDir/in.md': {},
      'h/.dot.md': {},
      'h/.git': { kind: 'directory' },
      'h/.git/config': {},
      'h/sub/.inner.md': {},
      'h/sub/ok.md': {},
    });

  it('ignoreHidden なし: isHidden の物（とその下）は飛ばし、. で始まる物は返す', () => {
    const { vfs } = tree();
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'h', recursive: true })).toEqual(
      byLocale(['h/visible.md', 'h/.dot.md', 'h/.git', 'h/.git/config', 'h/sub', 'h/sub/.inner.md', 'h/sub/ok.md']),
    );
  });

  it('ignoreHidden: . で始まる物とその下も飛ばす', () => {
    const { vfs } = tree();
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'h', recursive: true, ignoreHidden: true })).toEqual([
      'h/sub',
      'h/sub/ok.md',
      'h/visible.md',
    ]);
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'h', ignoreHidden: true })).toEqual(['h/sub', 'h/visible.md']);
  });

  it('隠しの物を根に指せば、その中は列挙できる（根自身は判定しない）', () => {
    const { vfs } = tree();
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'h/.git', ignoreHidden: true })).toEqual(['h/.git/config']);
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'h/flaggedDir' })).toEqual(['h/flaggedDir/in.md']);
  });
});

describe('VfsService.listFiles: ファイルを指す・無いパス', () => {
  it('ファイルを指すとそのファイル 1 件。recursive・ignoreHidden は効かない', () => {
    const { vfs } = build({ 'f/.x.md': {} });
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'f/.x.md' })).toEqual(['f/.x.md']);
    expect(vfs.listFiles(USER_PRINCIPAL, { path: '/f/.x.md', recursive: true, ignoreHidden: true })).toEqual([
      'f/.x.md',
    ]);
  });

  it('detail でファイルを指すと stat() と同じ物（ゴミ箱の欄・管轄の印も付く）', () => {
    const { vfs } = build({ 'trash/1_x.md': { meta: { deletedAt: 1, trashedFrom: 'data/x.md' } } });
    vfs.setProviderManager({
      isMountPoint: () => false,
      findProviderForPath: () => ({ mountPath: '', pid: 'p' }),
      isProviderAlive: () => false,
    } as any);
    const r = vfs.listFiles(USER_PRINCIPAL, { path: 'trash/1_x.md', detail: true }) as VfsStat[];
    expect(r).toEqual([vfs.stat(USER_PRINCIPAL, 'trash/1_x.md')]);
    expect(r[0].deletedAt).toBe(1);
    expect(r[0].trashedFrom).toBe('data/x.md');
    expect(r[0].syncProvider).toEqual({ mountPath: '', pid: 'p', alive: false });
  });

  it('無いパスは ENOENT（途中が無い・最後が無い）', () => {
    const { vfs } = build({ 'e/a.md': {} });
    expect(() => vfs.listFiles(USER_PRINCIPAL, { path: 'nope' })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => vfs.listFiles(USER_PRINCIPAL, { path: 'e/nope', recursive: true, detail: true })).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
    expect(() => vfs.listFiles(USER_PRINCIPAL, { path: 'e/a.md/x' })).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
  });

  it('空のフォルダは空の配列', () => {
    const { vfs } = build({ empty: { kind: 'directory' } });
    expect(vfs.listFiles(USER_PRINCIPAL, { path: 'empty', recursive: true, detail: true })).toEqual([]);
  });
});

describe('VfsService.listFiles: 返した物は繋がっていない写し', () => {
  it('flags・acl を書き換えても索引のノードは変わらない（列挙）', () => {
    const { vfs, store, ids } = build({ 'm/a.md': {}, 'm/d': { kind: 'directory' } });
    const before = JSON.stringify([...store.memoryMap.values()]);
    const r = vfs.listFiles(USER_PRINCIPAL, { path: 'm', recursive: true, detail: true }) as VfsStat[];
    for (const s of r) {
      s.flags.isHidden = true;
      s.flags.isSystem = true;
      s.acl.owner.id = 'evil';
      s.acl.rules.push({ principal: { type: 'user', id: 'x' }, permissions: ['manage'] });
      s.acl.rules[0].permissions.push('manage');
      s.acl.rules[0].principal.type = 'user';
    }
    expect(JSON.stringify([...store.memoryMap.values()])).toBe(before);
    const node = store.getNode(ids.get('m/a.md')!)!;
    expect(r[0].flags).not.toBe(node.flags);
    expect(r[0].acl).not.toBe(node.acl);
    // 2 回目の列挙も元のまま
    const again = vfs.listFiles(USER_PRINCIPAL, { path: 'm', detail: true }) as VfsStat[];
    expect(again[0].acl).toEqual(OPEN_ACL());
    expect(again[0].flags).toEqual({ isSystem: false, isTrashed: false });
  });

  it('2 つの項目が flags・acl を共有しない', () => {
    const { vfs } = build({ 'm/a.md': {}, 'm/b.md': {} });
    const [a, b] = vfs.listFiles(USER_PRINCIPAL, { path: 'm', detail: true }) as VfsStat[];
    a.acl.rules.length = 0;
    expect(b.acl.rules.length).toBe(1);
  });
});

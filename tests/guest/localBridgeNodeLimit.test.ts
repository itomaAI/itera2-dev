/**
 * tests/guest/localBridgeNodeLimit.test.ts
 * Local Bridge: VFS のノードの数の上限（T-0830）
 *
 * 対象は `vfs_root/system/services/local_bridge.html`（ゲスト実装）。実装をコピーせず、ソースから
 * 関数を取り出して評価する（tests/guest/README.md）。調停（reconcile）そのものも取り出し、
 * ネットワークとアンカーの置き場だけを偽物にして、巡回を何度か回す。
 *
 * 守ること:
 *   1. 入り切らない巡回では、stub もフォルダも 1 つも新しく作らない（送る・差し替えるは今のまま）
 *   2. 知らせは 1 回（同じマウント・同じ不足の数では繰り返さない）
 *   3. 空きが出来た次の巡回で入る
 *   4. **作らなかった物が削除の分岐に流れない**（ホストへ DELETE が飛ばない・アンカーに載らない）
 *   5. 途中で ENOSPC に当たっても（数え違い・古いホスト）、作れなかったフォルダをアンカーに載せない
 *      （載せると次の巡回で isLocallyDeleted と読まれ、ホストのフォルダに DELETE が飛ぶ）
 *   6. nodes を返さない古いホストでは、前もって数えない（今のまま）
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SOURCE = readFileSync(resolve(__dirname, '../../vfs_root/system/services/local_bridge.html'), 'utf-8');

function extract(pattern: RegExp, name: string): string {
  const m = SOURCE.match(pattern);
  if (!m) throw new Error(`local_bridge.html から ${name} を取り出せなかった。実装の書き方が変わった可能性がある。`);
  return m[0];
}
const fn = (name: string, args: string) =>
  extract(new RegExp(`(async )?function ${name}\\(${args}\\) \\{[\\s\\S]*?\\n {8}\\}`), name);

const NODE_BLOCK = extract(
  /\/\/ ---------- VFS のノードの数の上限（T-0830） ----------[\s\S]*?function notifyNodeLimitOnce\(key, msg\) \{[\s\S]*?\n {8}\}/,
  'node limit block',
);
const PURE = [
  NODE_BLOCK,
  fn('ensureDirRecursive', 'dir, knownDirs, strict'),
  fn('parentPath', 'full'),
  fn('isConflict', 'l, r, a, same'),
  fn('tombstoneCovers', 'l, a, same'),
  fn('isLocallyDeleted', 'l, r, a, same'),
  fn('classifyVanished', 'l, a, same'),
  fn('isDegenerateListing', 'remoteCount, anchorCount'),
  fn('reconcile', 'mount'),
].join('\n');

/** 偽の VFS: ノードの数の上限を本物と同じ規則で当てる（いまの数＋1 > max で ENOSPC。既に在れば EEXIST） */
class FakeVfs {
  nodes = new Map<string, { kind: 'file' | 'directory'; hash: string | null; stub?: boolean }>();
  max = Infinity;
  reportNodes = true;
  created: string[] = [];
  constructor(paths: Record<string, { kind: 'file' | 'directory'; hash: string | null }>) {
    for (const [p, v] of Object.entries(paths)) this.nodes.set(p, { ...v });
  }
  private refuse() {
    const e: any = new Error(`VFS node limit reached: ${this.nodes.size} of ${this.max} files and folders.`);
    e.code = 'ENOSPC';
    throw e;
  }
  fs = {
    mkdir: async (p: string) => {
      if (this.nodes.has(p)) {
        const e: any = new Error(`Path already exists: ${p}`);
        e.code = 'EEXIST';
        throw e;
      }
      if (this.nodes.size + 1 > this.max) this.refuse();
      this.nodes.set(p, { kind: 'directory', hash: null });
      this.created.push(p);
    },
    createStub: async (p: string, meta: any) => {
      if (!this.nodes.has(p) && this.nodes.size + 1 > this.max) this.refuse();
      if (!this.nodes.has(p)) this.created.push(p);
      this.nodes.set(p, { kind: 'file', hash: meta.hash ?? null, stub: true });
    },
    getSyncState: async (mountPath: string) => {
      const out: Record<string, any> = {};
      for (const [p, v] of this.nodes) if (p.startsWith(mountPath + '/')) out[p] = { kind: v.kind, hash: v.hash };
      return out;
    },
    getUsage: async () => ({
      used: 0,
      max: 1,
      reserved: 0,
      ...(this.reportNodes ? { nodes: { used: this.nodes.size, warn: 1, max: this.max } } : {}),
    }),
    read: async () => new Uint8Array([1]),
    delete: async (p: string) => {
      this.nodes.delete(p);
    },
    list: async () => [],
  };
}

const MOUNT = 'local/m/r';

function world(opts: {
  vfs: Record<string, { kind: 'file' | 'directory'; hash: string | null }>;
  remote: Record<string, any>;
  anchor: Record<string, any>;
}) {
  const vfs = new FakeVfs({
    local: { kind: 'directory', hash: null },
    'local/m': { kind: 'directory', hash: null },
    [MOUNT]: { kind: 'directory', hash: null },
    ...opts.vfs,
  });
  const state = { anchor: { ...opts.anchor }, remote: opts.remote };
  const calls = { deletes: [] as string[], puts: [] as string[], notices: [] as string[], halts: [] as string[] };
  const MetaOS = {
    fs: vfs.fs,
    host: { notify: (msg: string) => calls.notices.push(msg) },
    ai: { log: () => {} },
  };
  const deps: Record<string, unknown> = {
    MetaOS,
    log: () => {},
    yieldToUi: async () => {},
    getJson: async (_c: any, path: string, o?: any) => {
      if (path.endsWith('/meta')) return JSON.parse(JSON.stringify(state.remote));
      if (o?.method === 'PUT') {
        const rel = path.split('/file/')[1];
        calls.puts.push(rel);
        state.remote[rel] = { kind: 'file', hash: `put-${rel}`, size: 1, updatedAt: 1 };
        return { size: 1, updatedAt: 1, hash: `put-${rel}` };
      }
      throw new Error(`unexpected ${path}`);
    },
    bridgeFetch: async (_c: any, path: string, o?: any) => {
      if (o?.method === 'DELETE') calls.deletes.push(path.split('/file/')[1]);
      return { ok: true };
    },
    loadAnchor: async () => ({ entries: JSON.parse(JSON.stringify(state.anchor)), identity: null }),
    saveAnchor: async (_c: any, _r: any, _p: any, next: any) => {
      state.anchor = JSON.parse(JSON.stringify(next));
    },
    halt: (_m: any, reason: string) => calls.halts.push(reason),
    identityMismatch: () => null,
    compiledIgnoreFor: () => null,
    isIgnoredCompiled: (rel: string) => rel.startsWith('ignored/'),
    notifyVanishOnce: () => {},
    vanishNotified: new Set(),
    conflictNotified: new Set(),
    resolveConflict: async () => {
      throw new Error('no conflict expected');
    },
  };
  const names = Object.keys(deps);
  const factory = new Function(...names, `${PURE}\nreturn { reconcile, countNewFromHost, nodeRoom };`);
  const api = factory(...names.map((n) => deps[n]));
  const mount = { conn: { name: 'm' }, root: 'r', mountPath: MOUNT, rootPath: '/x' };
  return { vfs, state, calls, pass: () => api.reconcile(mount), api };
}

const F = (hash: string) => ({ kind: 'file', hash, size: 1, updatedAt: 1 });
const D = () => ({ kind: 'directory', hash: null, size: 0, updatedAt: 1 });

describe('countNewFromHost・nodeRoom（分岐 3 と同じ数え方）', () => {
  it('ホストに在り・VFS に無く・アンカーに無い物だけを数える（墓石・無視・既に在る物は数えない）', () => {
    const { api } = world({ vfs: {}, remote: {}, anchor: {} });
    const remote = {
      'a.md': F('1'),
      dir: D(),
      'dir/b.md': F('2'),
      'gone.md': { ...F('3'), isDeleted: true },
      'ignored/x.md': F('4'),
      'have.md': F('5'),
      'anchored.md': F('6'),
    };
    const local = { [`${MOUNT}/have.md`]: { kind: 'file', hash: '5' } };
    const anchor = { 'anchored.md': F('6') };
    expect(api.countNewFromHost(remote, local, anchor, MOUNT, (r: string) => r.startsWith('ignored/'))).toBe(3);
  });
  it('nodes を返さない古いホストでは確かめない', () => {
    const { api } = world({ vfs: {}, remote: {}, anchor: {} });
    expect(api.nodeRoom({ used: 1, max: 2 }, 10)).toEqual({ checked: false, fits: true });
    expect(api.nodeRoom(null, 10)).toEqual({ checked: false, fits: true });
    expect(api.nodeRoom({ nodes: { used: 'x', max: 5 } }, 10)).toEqual({ checked: false, fits: true });
    expect(api.nodeRoom({ nodes: { used: 7, warn: 5, max: 10 } }, 3).fits).toBe(true);
    expect(api.nodeRoom({ nodes: { used: 7, warn: 5, max: 10 } }, 4)).toMatchObject({ fits: false, free: 3 });
    expect(api.nodeRoom({ nodes: { used: 12, warn: 5, max: 10 } }, 1)).toMatchObject({ fits: false, free: 0 });
  });
});

describe('入り切らない巡回', () => {
  const setup = () =>
    world({
      vfs: {
        [`${MOUNT}/keep.md`]: { kind: 'file', hash: 'k' },
        [`${MOUNT}/mine.md`]: { kind: 'file', hash: 'm' }, // VFS で新しく作った（送る）
      },
      remote: { 'keep.md': F('k'), 'new1.md': F('n1'), dir1: D(), 'dir1/x.md': F('x') },
      anchor: { 'keep.md': F('k') },
    });

  it('1 つも作らない・送るのは続ける・知らせは 1 回・削除は飛ばない → 空きが出来た巡回で入る', async () => {
    const w = setup();
    w.vfs.max = w.vfs.nodes.size + 2; // 3 つ要るのに 2 つしか入らない
    await w.pass();
    expect(w.vfs.created).toEqual([]);
    expect(w.calls.puts).toEqual(['mine.md']);
    expect(w.calls.deletes).toEqual([]);
    expect(Object.keys(w.state.anchor).sort()).toEqual(['keep.md', 'mine.md']);
    expect(w.calls.notices.length).toBe(1);
    expect(w.calls.notices[0]).toContain('3 new files and folders');
    expect(w.calls.notices[0]).toContain('room for 2 more');

    // 同じ不足のまま、もう 2 回
    await w.pass();
    await w.pass();
    expect(w.vfs.created).toEqual([]);
    expect(w.calls.deletes).toEqual([]);
    expect(w.calls.notices.length).toBe(1);
    expect(Object.keys(w.state.anchor).sort()).toEqual(['keep.md', 'mine.md']);

    // 空きが出来た
    w.vfs.max = Infinity;
    await w.pass();
    expect(w.vfs.created.sort()).toEqual([`${MOUNT}/dir1`, `${MOUNT}/dir1/x.md`, `${MOUNT}/new1.md`]);
    expect(Object.keys(w.state.anchor).sort()).toEqual(['dir1', 'dir1/x.md', 'keep.md', 'mine.md', 'new1.md']);
    expect(w.calls.deletes).toEqual([]);
    // その次の巡回でも何も消さない
    await w.pass();
    expect(w.calls.deletes).toEqual([]);
  });

  it('初めてのマウント（アンカーが空）で入り切らなければ、何も作らない（＝ マウントを始めない）', async () => {
    const w = world({ vfs: {}, remote: { 'a.md': F('a'), b: D(), 'b/c.md': F('c') }, anchor: {} });
    w.vfs.max = w.vfs.nodes.size + 1;
    await w.pass();
    await w.pass();
    expect(w.vfs.created).toEqual([]);
    expect(w.state.anchor).toEqual({});
    expect(w.calls.deletes).toEqual([]);
    expect(w.calls.notices.length).toBe(1);
  });

  it('不足の数が変わったら、もう 1 度知らせる', async () => {
    const w = setup();
    w.vfs.max = w.vfs.nodes.size + 2;
    await w.pass();
    w.state.remote['more.md'] = F('mo');
    await w.pass();
    expect(w.calls.notices.length).toBe(2);
    expect(w.vfs.created).toEqual([]);
  });
});

describe('途中で ENOSPC に当たる（前もって数えない古いホスト・ほかの書き手）', () => {
  it('作れた物だけアンカーに載り、残りは作らずに 1 回だけ知らせ、削除は飛ばない', async () => {
    const w = world({ vfs: {}, remote: { dir1: D(), 'dir1/x.md': F('x'), 'new1.md': F('n1') }, anchor: {} });
    w.vfs.reportNodes = false;
    w.vfs.max = w.vfs.nodes.size + 1; // dir1 だけ入る
    await w.pass();
    expect(w.vfs.created).toEqual([`${MOUNT}/dir1`]);
    expect(Object.keys(w.state.anchor)).toEqual(['dir1']);
    expect(w.calls.notices.length).toBe(1);
    expect(w.calls.notices[0]).toContain('2 new files and folders from the host were not added');
    await w.pass();
    await w.pass();
    expect(w.calls.notices.length).toBe(1);
    expect(w.calls.deletes).toEqual([]);
    w.vfs.max = Infinity;
    await w.pass();
    expect(Object.keys(w.state.anchor).sort()).toEqual(['dir1', 'dir1/x.md', 'new1.md']);
    expect(w.calls.deletes).toEqual([]);
  });

  it('作れなかったフォルダはアンカーに載らない（載ると次の巡回でホストのフォルダに DELETE が飛ぶ）', async () => {
    const w = world({ vfs: {}, remote: { dir1: D(), 'dir1/x.md': F('x') }, anchor: {} });
    w.vfs.reportNodes = false;
    w.vfs.max = w.vfs.nodes.size; // 1 つも入らない
    await w.pass();
    expect(w.vfs.created).toEqual([]);
    expect(w.state.anchor).toEqual({});
    await w.pass();
    expect(w.calls.deletes).toEqual([]);
  });

  it('ensureDirRecursive は strict のときだけ ENOSPC を投げる（既に在るフォルダは黙って進む）', async () => {
    const w = world({ vfs: {}, remote: {}, anchor: {} });
    const factory = new Function('MetaOS', 'log', `${PURE}\nreturn ensureDirRecursive;`);
    const ensure = factory({ fs: w.vfs.fs, host: { notify() {} }, ai: { log() {} } }, () => {});
    w.vfs.max = w.vfs.nodes.size;
    await expect(ensure(`${MOUNT}/a/b`, new Set(), false)).resolves.toBeUndefined();
    await expect(ensure(`${MOUNT}/a/b`, new Set(), true)).rejects.toMatchObject({ code: 'ENOSPC' });
    await expect(ensure(MOUNT, new Set(), true)).resolves.toBeUndefined();
  });
});

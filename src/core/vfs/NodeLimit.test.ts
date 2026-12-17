import { describe, it, expect, beforeEach } from 'vitest';
import { VfsService } from './VfsService';
import { PathResolver } from './PathResolver';
import { VfsEventBus } from './VfsEventBus';
import { SYSTEM_PRINCIPAL, USER_PRINCIPAL, AGENT_PRINCIPAL, type Principal, type VfsNode } from './types';
import { DEFAULT_NODE_LIMITS, nodeLimitMessage, resolveNodeLimits } from './nodeLimits';
import { VFS_NODE_LIMITS } from '../../config/constants';
import { isVfsError } from './VfsError';

/**
 * src/core/vfs/NodeLimit.test.ts
 * VFS のノードの数の上限（T-0830。警告 10 万・断る 20 万・preferences.vfsNodeLimits で変えられる）
 *
 * 押さえること:
 *  1. 値の倒し方（resolveNodeLimits）: 未設定・負・0・小数・文字・巨大・オブジェクトでない・warn > max・投げる getter
 *  2. ノードを作る操作の 1 つずつが、線で断られ（ENOSPC・文に数）、1 つ手前では通る
 *     （新しいファイル・フォルダ・親フォルダつき・追記で新しく・stub・コピー〔ファイル・フォルダごと〕）
 *  3. コピーと親フォルダつきの書き込みは、1 つも作らずに断る
 *  4. 断らない操作（上書き・追記・改名・移動・削除・ゴミ箱へ・戻す・stub への差し替え）は、線の上でも通る
 *  5. OS 自身（SYSTEM_PRINCIPAL）は線の上でも作れる。ゲストの opts.system・特権デーモンの system 主体は抜けられない
 *  6. 既に線を越えた数から始めても、読める・一覧できる・消せる（増やす操作だけ断る）
 *  7. getUsage().nodes と setNodeLimits（次の操作から効く）
 * NodeStore（IndexedDB）と ContentStore（OPFS）は、同じ形のメモリ版で置き換える。
 */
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
  getTotalSize() {
    let n = 0;
    for (const node of this.memoryMap.values())
      if (node.kind === 'file' && node.meta.syncState !== 'stub') n += node.meta.size || 0;
    return n;
  }
  getNodeCount() {
    return this.memoryMap.size;
  }
  private add(node: VfsNode) {
    if (!this.childrenIndex.has(node.parentId)) this.childrenIndex.set(node.parentId, new Map());
    this.childrenIndex.get(node.parentId)!.set(node.name, node.id);
  }
  private remove(node: VfsNode) {
    this.childrenIndex.get(node.parentId)?.delete(node.name);
  }
  async commitTransaction(puts: VfsNode[], deletes: string[]) {
    for (const id of deletes) {
      const ex = this.memoryMap.get(id);
      if (ex) {
        this.remove(ex);
        this.memoryMap.delete(id);
      }
    }
    for (const node of puts) {
      const ex = this.memoryMap.get(node.id);
      if (ex) this.remove(ex);
      this.memoryMap.set(node.id, node);
      this.add(node);
    }
  }
}

class MemoryContentStore {
  blobs = new Map<string, Blob>();
  async write(key: string, content: string | Uint8Array | Blob) {
    this.blobs.set(key, content instanceof Blob ? content : new Blob([content as BlobPart]));
    return { backend: 'memory' as const, key };
  }
  async readText(ref: { key: string }) {
    return (await this.blobs.get(ref.key)?.text()) ?? '';
  }
  async readBlob(ref: { key: string }) {
    return this.blobs.get(ref.key) ?? new Blob([]);
  }
  async withBlob<T>(ref: { key: string }, use: (b: Blob) => Promise<T>) {
    return use(this.blobs.get(ref.key) ?? new Blob([]));
  }
  async delete(ref: { key: string }) {
    this.blobs.delete(ref.key);
  }
  async exists(ref: { key: string }) {
    return this.blobs.has(ref.key);
  }
}

let ns: MemoryNodeStore;
let vfs: VfsService;
const U = USER_PRINCIPAL;

beforeEach(async () => {
  ns = new MemoryNodeStore();
  vfs = new VfsService(ns as any, new MemoryContentStore() as any, new PathResolver(ns as any), new VfsEventBus());
  // 土台: data/a.md・data/dir/{x.md, y.md, sub/z.md}・stubs/s.md
  await vfs.writeFile(U, 'data/a.md', 'a');
  await vfs.writeFile(U, 'data/dir/x.md', 'x');
  await vfs.writeFile(U, 'data/dir/y.md', 'y');
  await vfs.writeFile(U, 'data/dir/sub/z.md', 'z');
  await vfs.createStub(U, 'stubs/s.md', { size: 3 });
});

/** 断る線を「いまの数＋extra」にする */
function lineAt(extra: number) {
  const n = ns.getNodeCount();
  vfs.setNodeLimits({ warn: 1, max: n + extra });
  return n;
}

async function expectRefused(p: Promise<unknown>, used: number, adding: number, max: number) {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err, 'should be refused').not.toBeNull();
  expect(isVfsError(err)).toBe(true);
  expect(err.code).toBe('ENOSPC');
  expect(err.message).toBe(nodeLimitMessage(used, adding, max));
  expect(err.message).toContain(max.toLocaleString('en-US'));
}

describe('resolveNodeLimits（値の倒し方。投げない）', () => {
  it('既定は 10 万・20 万', () => {
    expect(DEFAULT_NODE_LIMITS).toEqual({ warn: 100_000, max: 200_000 });
    expect(VFS_NODE_LIMITS).toEqual({ WARN: 100_000, MAX: 200_000 });
  });
  it('未設定・オブジェクトでない値は既定', () => {
    for (const raw of [undefined, null, 'abc', 5, true, [1, 2], () => 1]) {
      expect(resolveNodeLimits(raw)).toEqual({ warn: 100_000, max: 200_000 });
    }
  });
  it('正の整数でない欄は、その欄だけ既定', () => {
    const bad = [-1, 0, 1.5, '100', NaN, Infinity, -Infinity, 2 ** 53, 1e300, null, {}, []];
    for (const v of bad) {
      expect(resolveNodeLimits({ warn: v, max: 300_000 })).toEqual({ warn: 100_000, max: 300_000 });
      expect(resolveNodeLimits({ warn: 50_000, max: v })).toEqual({ warn: 50_000, max: 200_000 });
    }
  });
  it('正しい値はそのまま', () => {
    expect(resolveNodeLimits({ warn: 7, max: 9 })).toEqual({ warn: 7, max: 9 });
    expect(resolveNodeLimits({ max: 500_000 })).toEqual({ warn: 100_000, max: 500_000 });
    expect(resolveNodeLimits({ warn: 150_000 })).toEqual({ warn: 150_000, max: 200_000 });
  });
  it('warn が max を超えるなら warn = max', () => {
    expect(resolveNodeLimits({ warn: 10, max: 5 })).toEqual({ warn: 5, max: 5 });
    expect(resolveNodeLimits({ max: 50 })).toEqual({ warn: 50, max: 50 });
    // max が壊れて既定に倒れ、warn がそれを超える
    expect(resolveNodeLimits({ warn: 300_000, max: -1 })).toEqual({ warn: 200_000, max: 200_000 });
  });
  it('読むと投げる値でも既定を返す', () => {
    const evil = {
      get warn(): number {
        throw new Error('boom');
      },
    };
    expect(resolveNodeLimits(evil)).toEqual({ warn: 100_000, max: 200_000 });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(resolveNodeLimits(revoked.proxy)).toEqual({ warn: 100_000, max: 200_000 });
  });
  it('setNodeLimits は倒した値を返し、getNodeLimits に効く。壊れた値でも投げない', () => {
    expect(vfs.setNodeLimits({ warn: 'x', max: 0 })).toEqual({ warn: 100_000, max: 200_000 });
    expect(vfs.setNodeLimits({ warn: 3, max: 4 })).toEqual({ warn: 3, max: 4 });
    expect(vfs.getNodeLimits()).toEqual({ warn: 3, max: 4 });
    expect(vfs.setNodeLimits(undefined)).toEqual({ warn: 100_000, max: 200_000 });
  });
});

describe('ノードを作る操作は線で断られ、1 つ手前では通る', () => {
  it('新しいファイル（writeFile）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.writeFile(U, 'data/new.md', 'n'), n, 1, n);
    expect(vfs.exists(U, 'data/new.md')).toBe(false);
    lineAt(1);
    await vfs.writeFile(U, 'data/new.md', 'n');
    expect(ns.getNodeCount()).toBe(n + 1);
  });
  it('フォルダ（mkdir）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.mkdir(U, 'data/newdir'), n, 1, n);
    lineAt(1);
    await vfs.mkdir(U, 'data/newdir');
    expect(vfs.exists(U, 'data/newdir')).toBe(true);
  });
  it('親フォルダつきの新しいファイル: 親の分も数え、1 つも作らずに断る', async () => {
    const n = lineAt(2); // p/q/r.md は 3 つ作る
    await expectRefused(vfs.writeFile(U, 'p/q/r.md', 'r'), n, 3, n + 2);
    expect(ns.getNodeCount()).toBe(n);
    expect(vfs.exists(U, 'p')).toBe(false);
    lineAt(3);
    await vfs.writeFile(U, 'p/q/r.md', 'r');
    expect(ns.getNodeCount()).toBe(n + 3);
  });
  it('親フォルダつきの mkdir', async () => {
    const n = lineAt(1);
    await expectRefused(vfs.mkdir(U, 'm1/m2'), n, 2, n + 1);
    expect(vfs.exists(U, 'm1')).toBe(false);
    lineAt(2);
    await vfs.mkdir(U, 'm1/m2');
  });
  it('追記で新しく作る（appendFile）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.appendFile(U, 'data/log.txt', 'l'), n, 1, n);
    lineAt(1);
    await vfs.appendFile(U, 'data/log.txt', 'l');
    expect(await vfs.readFile(U, 'data/log.txt')).toBe('l');
  });
  it('同期の stub（createStub）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.createStub(U, 'stubs/t.md', { size: 1 }), n, 1, n);
    lineAt(1);
    await vfs.createStub(U, 'stubs/t.md', { size: 1 });
    expect(vfs.stat(U, 'stubs/t.md').syncState).toBe('stub');
  });
  it('コピー（ファイル）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.copyFile(U, 'data/a.md', 'data/b.md'), n, 1, n);
    lineAt(1);
    await vfs.copyFile(U, 'data/a.md', 'data/b.md');
    expect(await vfs.readFile(U, 'data/b.md')).toBe('a');
  });
  it('コピー（ファイル・無い親フォルダへ）は親の分も数える', async () => {
    const n = lineAt(1);
    await expectRefused(vfs.copyFile(U, 'data/a.md', 'cp/b.md'), n, 2, n + 1);
    expect(vfs.exists(U, 'cp')).toBe(false);
    lineAt(2);
    await vfs.copyFile(U, 'data/a.md', 'cp/b.md');
  });
  it('コピー（フォルダごと）: 全部を先に数え、1 つも作らずに断る', async () => {
    // data/dir = dir・x・y・sub・z の 5 つ
    const n = lineAt(4);
    await expectRefused(vfs.copyFile(U, 'data/dir', 'data/dir2'), n, 5, n + 4);
    expect(ns.getNodeCount()).toBe(n);
    expect(vfs.exists(U, 'data/dir2')).toBe(false);
    lineAt(5);
    await vfs.copyFile(U, 'data/dir', 'data/dir2');
    expect(ns.getNodeCount()).toBe(n + 5);
    expect(await vfs.readFile(U, 'data/dir2/sub/z.md')).toBe('z');
  });
  it('コピーはゴミ箱の印の付いた子を数えない（写さないので。copyRecursive と同じ選び方）', async () => {
    // 生きたフォルダの下に isTrashed の子が残っている形（古い索引など）を直に作る
    const y = [...ns.memoryMap.values()].find((n) => n.name === 'y.md')!;
    ns.memoryMap.set(y.id, { ...y, flags: { ...y.flags, isTrashed: true } });
    const n = lineAt(4); // dir・x・sub・z の 4 つ（y は写さない）
    await vfs.copyFile(U, 'data/dir', 'data/dir3');
    expect(ns.getNodeCount()).toBe(n + 4);
    expect(vfs.exists(U, 'data/dir3/y.md')).toBe(false);
  });
  it('同時に走る作成（コピーと新しいファイル）でも、断る線を越えない', async () => {
    const n = lineAt(5); // data/dir のコピー（5 つ）がちょうど入る
    const results = await Promise.allSettled([
      vfs.copyFile(U, 'data/dir', 'data/dir4'),
      vfs.writeFile(U, 'data/other.md', 'o'),
    ]);
    expect(ns.getNodeCount()).toBeLessThanOrEqual(n + 5);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused.length).toBe(1);
    expect((refused[0] as PromiseRejectedResult).reason.code).toBe('ENOSPC');
  });
});

describe('断らない操作は、線の上（越えていても）通る', () => {
  beforeEach(async () => {
    await vfs.deleteFile(U, 'data/dir/x.md'); // trash/ を先に作っておく例と、作らない例の両方を下で見る
  });
  function over() {
    const n = ns.getNodeCount();
    vfs.setNodeLimits({ warn: 1, max: Math.max(1, n - 3) }); // いまの数より 3 少ない
    return n;
  }
  it('上書き', async () => {
    const n = over();
    await vfs.writeFile(U, 'data/a.md', 'A', { overwrite: true });
    expect(await vfs.readFile(U, 'data/a.md')).toBe('A');
    expect(ns.getNodeCount()).toBe(n);
  });
  it('追記（既に在るファイル）', async () => {
    over();
    await vfs.appendFile(U, 'data/a.md', 'more');
    expect(await vfs.readFile(U, 'data/a.md')).toBe('a\nmore');
  });
  it('既に在る stub の差し替え（createStub）', async () => {
    over();
    await vfs.createStub(U, 'stubs/s.md', { size: 9 });
    expect(vfs.stat(U, 'stubs/s.md').size).toBe(9);
  });
  it('改名・移動（無い親フォルダへの移動も）', async () => {
    over();
    await vfs.rename(U, 'data/a.md', 'data/a2.md');
    await vfs.rename(U, 'data/a2.md', 'data/dir/a3.md');
    await vfs.rename(U, 'data/dir/a3.md', 'elsewhere/deep/a4.md'); // 親を 2 つ作るが、移動なので断らない
    expect(await vfs.readFile(U, 'elsewhere/deep/a4.md')).toBe('a');
  });
  it('削除（ゴミ箱へ・ゴミ箱を新しく作る場合も）と、完全な削除', async () => {
    // trash/ を消してから（ゴミ箱のフォルダを作るのは削除の一部）
    await vfs.deleteFile(SYSTEM_PRINCIPAL, 'trash', { permanent: true });
    expect(vfs.exists(U, 'trash')).toBe(false);
    const n = over();
    await vfs.deleteFile(U, 'data/a.md');
    expect(vfs.exists(U, 'trash')).toBe(true);
    expect(ns.getNodeCount()).toBe(n + 1); // trash/ の 1 つ（増えるが断らない）
    await vfs.deleteFile(U, 'data/dir/y.md', { permanent: true });
    expect(vfs.exists(U, 'data/dir/y.md')).toBe(false);
  });
  it('ゴミ箱から戻す（元の親フォルダが無くても）', async () => {
    const trashed = vfs.listFiles(U, { path: 'trash' })[0];
    expect(trashed).toBeTruthy();
    await vfs.deleteFile(U, 'data/dir', { permanent: true }); // 元の親を無くす
    over();
    const back = await vfs.restore(U, `trash/${String(trashed).split('/').pop()}`);
    expect(back).toBe('data/dir/x.md');
    expect(await vfs.readFile(U, 'data/dir/x.md')).toBe('x');
  });
});

describe('誰が作るか', () => {
  it('OS 自身（SYSTEM_PRINCIPAL）は線の上でも作れる（ファイル・親フォルダ・追記・コピー・stub）', async () => {
    const n = lineAt(0);
    await vfs.writeFile(SYSTEM_PRINCIPAL, 'system/logs/vfs_events/2026-12-07.jsonl', '{}', { system: true });
    await vfs.appendFile(SYSTEM_PRINCIPAL, 'system/logs/process_events/2026-12-07.jsonl', '{}', { system: true });
    await vfs.mkdir(SYSTEM_PRINCIPAL, 'system/temp/sessions/s1');
    await vfs.copyFile(SYSTEM_PRINCIPAL, 'data/dir', 'system/upstream/dir');
    await vfs.createStub(SYSTEM_PRINCIPAL, 'system/temp/stub.md', { size: 1 });
    expect(ns.getNodeCount()).toBeGreaterThan(n);
  });
  it('利用者が opts.system を付けても抜けられない（ゲストの fs:write は opts をそのまま渡す）', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.writeFile(U, 'data/s.md', 's', { system: true }), n, 1, n);
    await expectRefused(vfs.appendFile(U, 'data/s.md', 's', { system: true }), n, 1, n);
  });
  it('特権の表に載ったデーモンの主体（type system・id がアプリ）は抜けられない', async () => {
    const daemon: Principal = { type: 'system', id: 'local_bridge' };
    const n = lineAt(0);
    await expectRefused(vfs.createStub(daemon, 'stubs/u.md', { size: 1 }), n, 1, n);
    await expectRefused(vfs.writeFile(daemon, 'stubs/u.md', 'u'), n, 1, n);
  });
  it('AI（agent）も断られる', async () => {
    const n = lineAt(0);
    await expectRefused(vfs.writeFile(AGENT_PRINCIPAL, 'data/ai.md', 'x'), n, 1, n);
  });
});

describe('既に線を越えている数から始める', () => {
  it('読める・一覧できる・stat できる・消せる。増やす操作だけ断り、減らせばまた作れる', async () => {
    // 合成のノードを足して、断る線（5）の 4 倍ほどにする
    for (let i = 0; i < 10; i++) await vfs.writeFile(SYSTEM_PRINCIPAL, `bulk/f${i}.md`, `${i}`);
    vfs.setNodeLimits({ warn: 3, max: 5 });
    const n = ns.getNodeCount();
    expect(n).toBeGreaterThan(5);
    expect(await vfs.readFile(U, 'bulk/f3.md')).toBe('3');
    expect(vfs.listFiles(U, { path: 'bulk' }).length).toBe(10);
    expect(vfs.stat(U, 'data/a.md').kind).toBe('file');
    await expectRefused(vfs.writeFile(U, 'data/new.md', 'n'), n, 1, 5);
    const u = vfs.getUsage();
    expect(u.nodes).toEqual({ used: n, warn: 3, max: 5 });
    // 消して線の下へ戻せば、また作れる
    await vfs.deleteFile(U, 'bulk', { permanent: true });
    await vfs.deleteFile(U, 'data', { permanent: true });
    const m = ns.getNodeCount();
    expect(m).toBeLessThan(5);
    await vfs.writeFile(U, 'data2.md', 'n');
    expect(ns.getNodeCount()).toBe(m + 1);
  });
});

describe('getUsage().nodes と、設定の変更が次の操作から効くこと', () => {
  it('既定の線と、いまの数', () => {
    const u = vfs.getUsage();
    expect(u.nodes).toEqual({ used: ns.getNodeCount(), warn: 100_000, max: 200_000 });
    // 前からの欄はそのまま
    expect(Object.keys(u).sort()).toEqual(['isFull', 'max', 'nodes', 'percent', 'reserved', 'used']);
  });
  it('setNodeLimits の後の操作から新しい線、既定に戻すと断らない', async () => {
    const n = ns.getNodeCount();
    vfs.setNodeLimits({ max: n });
    await expectRefused(vfs.writeFile(U, 'data/n1.md', '1'), n, 1, n);
    expect(vfs.getUsage().nodes).toEqual({ used: n, warn: n, max: n });
    vfs.setNodeLimits(undefined);
    await vfs.writeFile(U, 'data/n1.md', '1');
    expect(vfs.getUsage().nodes.max).toBe(200_000);
  });
});

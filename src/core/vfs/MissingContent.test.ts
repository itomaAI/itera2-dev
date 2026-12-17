/**
 * src/core/vfs/MissingContent.test.ts
 * 「一覧は在るが中身が無い」を居座らせない（T-1432）
 *
 * 原理: 手元はプロバイダの向こう側の写しである。中身が手元に無いファイルは stub であり、stub は読むときに取り直す。
 * 「中身が手元に在るか」は、ノードの記録（contentRef）と OPFS の実物の 2 か所に在る。食い違ったら記録を実物に合わせる
 * （stub にする）。そこから先は、前から在る stub の道。
 *
 *   読み（readFile / readBlob / withBlob / readBlobHeld） … 鍵が無ければ stub に直して取り寄せる
 *   追記・複写（錠の中で中身を開く操作）                   … 錠を出て同じ口を通し、やり直す
 *   取り寄せられない                                       … ESTUB。なぜ取れないかを文に書く。ノードは stub のまま（記録は正しい）
 *   fsck                                                   … 空のファイルを作らず、stub に戻す
 *   まとめての突き合わせ（reconcileMissingContents・fsck） … 鍵の無いノードをまとめて stub にする
 *   パスを変える操作（改名・移動・ゴミ箱・復元・複写）     … 動かす前に鍵を見て、無ければ取り直す
 *   1 件見つけたら                                         … 残りを背後で見る（起動のたびには突き合わせない）
 */

import { describe, it, expect, afterEach } from 'vitest';
import { ContentStore } from './ContentStore';
import { VfsService } from './VfsService';
import { VfsFsck } from './VfsFsck';
import { reconcileMissingContents } from './stubNode';
import { PathResolver } from './PathResolver';
import { VfsEventBus } from './VfsEventBus';
import { ProviderManager } from './ProviderManager';
import { isVfsError } from './VfsError';
import { SYSTEM_PRINCIPAL, type VfsMutation, type VfsNode } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const S = SYSTEM_PRINCIPAL;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** NodeStore の最小の写し（IndexedDB なし）。VersionedContent.test.ts と同じ形 */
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
    return 0;
  }
  getNodeCount() {
    return this.memoryMap.size;
  }
  rebuildIndex() {
    this.childrenIndex.clear();
    for (const n of this.memoryMap.values()) this.add(n);
  }
  private add(node: VfsNode) {
    if (!this.childrenIndex.has(node.parentId)) this.childrenIndex.set(node.parentId, new Map());
    this.childrenIndex.get(node.parentId)!.set(node.name, node.id);
  }
  private remove(node: VfsNode) {
    this.childrenIndex.get(node.parentId)?.delete(node.name);
  }
  async putNode(node: VfsNode) {
    await this.commitTransaction([node], []);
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

/** OPFS の根の最小の写し */
function makeOpfs() {
  const files = new Map<string, Blob>();
  const root = {
    getFileHandle: async (key: string, opts?: { create?: boolean }) => {
      if (!files.has(key) && !opts?.create) throw Object.assign(new Error(key), { name: 'NotFoundError' });
      return {
        createWritable: async () => ({
          write: async (c: any) => {
            files.set(key, c instanceof Blob ? c : new Blob([c]));
          },
          close: async () => {},
          abort: async () => {},
        }),
        getFile: async () => {
          const f = files.get(key);
          if (!f) throw Object.assign(new Error(key), { name: 'NotFoundError' });
          return f;
        },
      };
    },
    removeEntry: async (key: string) => {
      if (!files.has(key)) throw Object.assign(new Error(key), { name: 'NotFoundError' });
      files.delete(key);
    },
    keys: () => files.keys(),
  };
  return { storage: { getDirectory: async () => root }, files };
}

const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');
afterEach(() => {
  if (originalStorage) Object.defineProperty(navigator, 'storage', originalStorage);
  else delete (navigator as any).storage;
});

/**
 * 核（本物の ContentStore・VfsService・ProviderManager）と、偽の OPFS・偽の同期プロバイダ。
 * - `mount`: プロバイダのマウント先（既定は根 ''）。null なら、どのプロバイダも居ない
 * - `remote`: 向こう側の中身（パス → 文字）。無いパスは取り寄せに失敗する
 * - `alive`: プロバイダのプロセスに届くか
 */
function setup(opts: { mount?: string | null; remote?: Record<string, string>; alive?: boolean } = {}) {
  const opfs = makeOpfs();
  Object.defineProperty(navigator, 'storage', { value: opfs.storage, configurable: true });
  const nodeStore = new MemoryNodeStore();
  const contentStore = new ContentStore({ retryDelaysMs: [] });
  const pathResolver = new PathResolver(nodeStore as any);
  const eventBus = new VfsEventBus();
  const vfs = new VfsService(nodeStore as any, contentStore, pathResolver, eventBus);

  const remote: Record<string, string> = { ...(opts.remote ?? {}) };
  const fetched: string[] = [];
  const state = { alive: opts.alive !== false };
  const processes = {
    isReachable: () => state.alive,
    notify: () => {},
    // プロバイダの取り寄せ: 向こう側の中身を、同じパスへ書く（実物のプロバイダと同じ結果）
    request: async (_pid: string, _action: string, payload: any): Promise<unknown> => {
      const path = payload.path as string;
      fetched.push(path);
      if (remote[path] === undefined) return false;
      await vfs.writeFile({ type: 'system', id: 'sync' }, path, remote[path], { overwrite: true });
      return true;
    },
  };
  const pm = new ProviderManager(eventBus, processes, pathResolver);
  vfs.setProviderManager(pm);
  const mount = opts.mount === undefined ? '' : opts.mount;
  if (mount !== null) pm.registerProvider(mount, 'sync');

  const mutations: VfsMutation[] = [];
  eventBus.subscribe((ms) => {
    mutations.push(...ms);
  });

  const nodeAt = (path: string) => nodeStore.getNode(pathResolver.getIdByPath(path) as string)!;
  /** 中身のファイルだけを消す（記録は「在る」と言ったまま） */
  const loseContent = (path: string) => {
    const key = nodeAt(path).contentRef!.key;
    if (!opfs.files.delete(key)) throw new Error(`no such key: ${key}`);
    return key;
  };
  /** どのノードも指していない鍵 */
  const unreferencedKeys = () => {
    const referenced = new Set<string>();
    for (const n of nodeStore.getAllNodes()) if (n.contentRef) referenced.add(n.contentRef.key);
    return [...opfs.files.keys()].filter((k) => !referenced.has(k));
  };

  return {
    vfs,
    nodeStore,
    contentStore,
    opfs,
    remote,
    fetched,
    state,
    mutations,
    nodeAt,
    loseContent,
    unreferencedKeys,
  };
}

const errorOf = async (p: Promise<unknown>): Promise<any> =>
  p.then(
    () => null,
    (e) => e,
  );

describe('読み: 鍵の無いファイルは stub に直して取り寄せる', () => {
  it('readFile: プロバイダの下なら、取り直した中身が返る。ノードは実体つきに戻る', async () => {
    const t = setup({ remote: { 'docs/a.md': 'remote body' } });
    await t.vfs.writeFile(S, 'docs/a.md', 'remote body', {});
    const before = t.nodeAt('docs/a.md');
    t.loseContent('docs/a.md');

    expect(await t.vfs.readFile(S, 'docs/a.md')).toBe('remote body');
    expect(t.fetched).toEqual(['docs/a.md']);

    const after = t.nodeAt('docs/a.md');
    expect(after.id).toBe(before.id);
    expect(after.meta.syncState).toBeUndefined();
    expect(t.opfs.files.has(after.contentRef!.key)).toBe(true);
    // もう 1 度読んでも取り寄せない
    expect(await t.vfs.readFile(S, 'docs/a.md')).toBe('remote body');
    expect(t.fetched).toEqual(['docs/a.md']);
  });

  it('readBlob・withBlob・readBlobHeld も同じ口を通る', async () => {
    for (const how of ['readBlob', 'withBlob', 'readBlobHeld'] as const) {
      const t = setup({ remote: { 'a.txt': 'R' } });
      await t.vfs.writeFile(S, 'a.txt', 'R', {});
      t.loseContent('a.txt');

      let text = '';
      if (how === 'readBlob') text = await (await t.vfs.readBlob(S, 'a.txt')).text();
      if (how === 'withBlob') text = await t.vfs.withBlob(S, 'a.txt', (b) => b.text());
      if (how === 'readBlobHeld') {
        const held = await t.vfs.readBlobHeld(S, 'a.txt', 'app1');
        text = await held.blob.text();
        expect(held.hold).toBe(t.nodeAt('a.txt').contentRef!.key);
        expect(t.contentStore.heldKeys('app1')).toEqual([held.hold]);
      }
      expect(text, how).toBe('R');
      expect(t.fetched, how).toEqual(['a.txt']);
    }
  });

  it('中身の在るファイルは、取り寄せない・書き換えない', async () => {
    const t = setup({ remote: { 'a.txt': 'other' } });
    await t.vfs.writeFile(S, 'a.txt', 'local', {});
    const before = JSON.stringify(t.nodeAt('a.txt'));
    await sleep(30);
    t.mutations.length = 0;

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('local');
    await sleep(30);
    expect(t.fetched).toEqual([]);
    expect(JSON.stringify(t.nodeAt('a.txt'))).toBe(before);
    expect(t.mutations).toEqual([]);
  });

  it('stub に直すとき、hash・大きさ・日付・版は据え置く。変更は核の名前で知らせる', async () => {
    // 向こう側に中身が無い ＝ 取り寄せは失敗する。stub に直したところで止まる
    const t = setup({ remote: {} });
    await t.vfs.writeFile(S, 'a.txt', 'local only', {});
    const before = t.nodeAt('a.txt');
    await sleep(30);
    t.mutations.length = 0;
    t.loseContent('a.txt');

    const e = await errorOf(t.vfs.readFile(S, 'a.txt'));
    expect(isVfsError(e) && e.code).toBe('ESTUB');

    const after = t.nodeAt('a.txt');
    expect(after.contentRef).toBeUndefined();
    expect(after.meta).toEqual({ ...before.meta, syncState: 'stub' });
    expect(after.acl).toEqual(before.acl);

    await sleep(30);
    expect(t.mutations.map((m) => [m.type, m.path, m.sourcePrincipal.id, m.changedProperties])).toEqual([
      ['MUTATE', 'a.txt', 'kernel', ['syncState', 'contentRef']],
    ]);
  });
});

describe('取り寄せられないとき: ESTUB。なぜ取れないかが文に在る。ノードは stub のまま', () => {
  it('どのプロバイダも居ない場所', async () => {
    const t = setup({ mount: 'cloud' });
    await t.vfs.writeFile(S, 'local/a.txt', 'x', {});
    const key = t.loseContent('local/a.txt');

    for (let i = 0; i < 2; i++) {
      const e = await errorOf(t.vfs.readFile(S, 'local/a.txt'));
      expect(isVfsError(e) && e.code, `read ${i}`).toBe('ESTUB');
      expect(e.message).toContain('Failed to fetch missing content for local/a.txt');
      expect(e.message).toContain('not on this device');
      expect(e.message).toContain('no sync provider covers this path');
      expect(e.message).not.toContain(key);
    }
    expect(t.fetched).toEqual([]);
    expect(t.nodeAt('local/a.txt').meta.syncState).toBe('stub');
  });

  it('プロバイダは居るが、動いていない', async () => {
    const t = setup({ alive: false, remote: { 'a.txt': 'R' } });
    await t.vfs.writeFile(S, 'a.txt', 'R', {});
    t.loseContent('a.txt');

    const e = await errorOf(t.vfs.readFile(S, 'a.txt'));
    expect(isVfsError(e) && e.code).toBe('ESTUB');
    expect(e.message).toContain('not on this device');
    expect(e.message).toContain('sync provider (sync) is not running');
    expect(t.nodeAt('a.txt').meta.syncState).toBe('stub');

    // プロバイダが戻れば、同じ読みで取り直せる
    t.state.alive = true;
    expect(await t.vfs.readFile(S, 'a.txt')).toBe('R');
  });

  it('プロバイダが中身を出せなかった', async () => {
    const t = setup({ remote: {} });
    await t.vfs.writeFile(S, 'a.txt', 'x', {});
    t.loseContent('a.txt');

    const e = await errorOf(t.vfs.readFile(S, 'a.txt'));
    expect(isVfsError(e) && e.code).toBe('ESTUB');
    expect(e.message).toContain('sync provider (sync) did not return the contents');
    expect(t.fetched).toEqual(['a.txt']);
  });

  it('書き直せば、ふつうのファイルに戻る', async () => {
    const t = setup({ mount: null });
    await t.vfs.writeFile(S, 'a.txt', 'x', {});
    t.loseContent('a.txt');
    await errorOf(t.vfs.readFile(S, 'a.txt'));

    await t.vfs.writeFile(S, 'a.txt', 'again', { overwrite: true });
    expect(await t.vfs.readFile(S, 'a.txt')).toBe('again');
    expect(t.nodeAt('a.txt').meta.syncState).toBeUndefined();
  });

  it('bypassFetch の読みは、stub と同じく空を返す（取り寄せない）', async () => {
    const t = setup({ remote: { 'a.txt': 'R' } });
    await t.vfs.writeFile(S, 'a.txt', 'R', {});
    t.loseContent('a.txt');

    expect(await t.vfs.readFile(S, 'a.txt', { bypassFetch: true })).toBe('');
    expect(t.fetched).toEqual([]);
    expect(t.nodeAt('a.txt').meta.syncState).toBe('stub');
  });
});

describe('追記: 元の中身が手元に無ければ、取り直してから足す', () => {
  it('鍵の無いファイルへの追記は、向こう側の中身の後ろに足される', async () => {
    const t = setup({ remote: { 'log.md': 'line1' } });
    await t.vfs.writeFile(S, 'log.md', 'line1', {});
    t.loseContent('log.md');

    await t.vfs.appendFile(S, 'log.md', 'line2', {});
    expect(await t.vfs.readFile(S, 'log.md')).toBe('line1\nline2');
    expect(t.fetched).toEqual(['log.md']);
    expect(t.unreferencedKeys()).toEqual([]);
  });

  it('取り直せなければ追記しない（空に足した結果を置かない）', async () => {
    const t = setup({ mount: null });
    await t.vfs.writeFile(S, 'log.md', 'line1', {});
    const before = t.nodeAt('log.md');
    t.loseContent('log.md');

    const e = await errorOf(t.vfs.appendFile(S, 'log.md', 'line2', {}));
    expect(isVfsError(e) && e.code).toBe('ESTUB');
    const after = t.nodeAt('log.md');
    expect(after.contentRef).toBeUndefined();
    expect(after.meta).toEqual({ ...before.meta, syncState: 'stub' });
    expect([...t.opfs.files.keys()]).toEqual([]);
  });
});

describe('複写: 元の中身が手元に無ければ、取り直してから写す', () => {
  it('ファイル', async () => {
    const t = setup({ remote: { 'a.txt': 'R' } });
    await t.vfs.writeFile(S, 'a.txt', 'R', {});
    t.loseContent('a.txt');

    await t.vfs.copyFile(S, 'a.txt', 'b.txt', {});
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('R');
    expect(await t.vfs.readFile(S, 'a.txt')).toBe('R');
    expect(t.fetched).toEqual(['a.txt']);
    expect(t.unreferencedKeys()).toEqual([]);
  });

  it('フォルダ: 中身の無い子が幾つ在っても、全部取り直して写す。余分な鍵を残さない', async () => {
    const remote = { 'd/1.txt': 'one', 'd/2.txt': 'two', 'd/sub/3.txt': 'three', 'd/sub/4.txt': 'four' };
    const t = setup({ remote });
    for (const [p, c] of Object.entries(remote)) await t.vfs.writeFile(S, p, c, {});
    t.loseContent('d/2.txt');
    t.loseContent('d/sub/3.txt');
    t.loseContent('d/sub/4.txt');

    await t.vfs.copyFile(S, 'd', 'e', {});
    for (const [p, c] of Object.entries(remote)) {
      expect(await t.vfs.readFile(S, p.replace(/^d\//, 'e/')), p).toBe(c);
    }
    expect([...t.fetched].sort()).toEqual(['d/2.txt', 'd/sub/3.txt', 'd/sub/4.txt']);
    expect(t.unreferencedKeys()).toEqual([]);
  });

  it('取り直せなければ写さない。行き先にノードも鍵も残さない', async () => {
    const t = setup({ mount: null });
    await t.vfs.writeFile(S, 'd/1.txt', 'one', {});
    await t.vfs.writeFile(S, 'd/2.txt', 'two', {});
    t.loseContent('d/2.txt');

    const e = await errorOf(t.vfs.copyFile(S, 'd', 'e', {}));
    expect(isVfsError(e) && e.code).toBe('ESTUB');
    expect(t.vfs.exists(S, 'e')).toBe(false);
    expect(t.unreferencedKeys()).toEqual([]);
    expect(t.nodeAt('d/2.txt').meta.syncState).toBe('stub');
    expect(await t.vfs.readFile(S, 'd/1.txt')).toBe('one');
  });
});

describe('fsck: 中身の無いノードは stub に戻す（空のファイルを作らない）', () => {
  it('contentRef を外して stub の印を付ける。hash・大きさ・版は据え置き。鍵は増えない', async () => {
    const t = setup({ remote: { 'a.txt': 'body' } });
    await t.vfs.writeFile(S, 'a.txt', 'body', {});
    await t.vfs.writeFile(S, 'b.txt', 'keep', {});
    const before = t.nodeAt('a.txt');
    t.loseContent('a.txt');
    const keysBefore = [...t.opfs.files.keys()];

    const report = await new VfsFsck(t.nodeStore as any, t.contentStore).runRepair();
    expect(report.missingContentsFixed).toBe(1);

    const after = t.nodeAt('a.txt');
    expect(after.contentRef).toBeUndefined();
    expect(after.meta).toEqual({ ...before.meta, syncState: 'stub' });
    expect([...t.opfs.files.keys()]).toEqual(keysBefore);

    // そこから先は stub の道: 読めば取り直す
    expect(await t.vfs.readFile(S, 'a.txt')).toBe('body');
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('keep');
  });
});

describe('まとめての突き合わせ（fsck が使う）: 鍵の無いノードをまとめて stub にする', () => {
  it('鍵の無いノードだけを stub にする。在るものには触れない', async () => {
    const t = setup({ remote: { 'a.txt': 'A', 'd/b.txt': 'B' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    await t.vfs.writeFile(S, 'd/b.txt', 'B', {});
    await t.vfs.writeFile(S, 'd/c.txt', 'C', {});
    const before = { a: t.nodeAt('a.txt'), b: t.nodeAt('d/b.txt'), c: JSON.stringify(t.nodeAt('d/c.txt')) };
    t.loseContent('a.txt');
    t.loseContent('d/b.txt');

    const r = await reconcileMissingContents(t.nodeStore as any, t.contentStore);
    expect(r.checked).toBe(3);
    expect(r.stubs.map((n) => n.name).sort()).toEqual(['a.txt', 'b.txt']);

    expect(t.nodeAt('a.txt').contentRef).toBeUndefined();
    expect(t.nodeAt('a.txt').meta).toEqual({ ...before.a.meta, syncState: 'stub' });
    expect(t.nodeAt('d/b.txt').meta).toEqual({ ...before.b.meta, syncState: 'stub' });
    expect(JSON.stringify(t.nodeAt('d/c.txt'))).toBe(before.c);

    // 2 度目は何もしない
    expect((await reconcileMissingContents(t.nodeStore as any, t.contentStore)).stubs).toEqual([]);
  });

  it('一覧に無いだけでは決めない: その鍵を 1 つ見て、在れば直さない', async () => {
    const t = setup();
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    const before = JSON.stringify(t.nodeAt('a.txt'));
    // 一覧だけが欠けている（鍵そのものは在る）
    const partial = { getAllKeys: async () => [], exists: (ref: any) => t.contentStore.exists(ref) };

    const r = await reconcileMissingContents(t.nodeStore as any, partial as any);
    expect(r.stubs).toEqual([]);
    expect(JSON.stringify(t.nodeAt('a.txt'))).toBe(before);
  });

  it('一覧が取れなければ投げる。何も変えない', async () => {
    const t = setup();
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    const before = JSON.stringify(t.nodeAt('a.txt'));
    t.loseContent('a.txt');
    const broken = {
      getAllKeys: async () => {
        throw new Error('OPFS List Keys Error: boom');
      },
      exists: async () => false,
    };

    await expect(reconcileMissingContents(t.nodeStore as any, broken as any)).rejects.toThrow('boom');
    expect(JSON.stringify(t.nodeAt('a.txt'))).toBe(before);
  });

  it('突き合わせた後は、パスを変える操作の前の実体化が拾う（改名しても中身を取り直せる）', async () => {
    const t = setup({ remote: { 'a.txt': 'A' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    t.loseContent('a.txt');
    await reconcileMissingContents(t.nodeStore as any, t.contentStore);

    await t.vfs.rename(S, 'a.txt', 'b.txt', {});
    expect(t.fetched).toEqual(['a.txt']);
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('A');
  });
});

describe('パスを変える操作: 鍵の無いファイルも、動かす前に取り直す（起動のたびには突き合わせない）', () => {
  it('改名: 記録が「在る」のままでも、旧パスで取り直してから動かす', async () => {
    const t = setup({ remote: { 'a.txt': 'A' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    t.loseContent('a.txt');

    await t.vfs.rename(S, 'a.txt', 'b.txt', {});
    expect(t.fetched).toEqual(['a.txt']);
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('A');
    // 新しいパスでは取り寄せていない（向こう側には、まだ無い）
    expect(t.fetched).toEqual(['a.txt']);
  });

  it('フォルダの移動: 鍵の無い子だけを取り直す。在る子は取り寄せない', async () => {
    const remote = { 'd/1.txt': 'one', 'd/2.txt': 'two', 'd/sub/3.txt': 'three' };
    const t = setup({ remote });
    for (const [p, c] of Object.entries(remote)) await t.vfs.writeFile(S, p, c, {});
    t.loseContent('d/2.txt');
    t.loseContent('d/sub/3.txt');

    await t.vfs.rename(S, 'd', 'e', {});
    expect([...t.fetched].sort()).toEqual(['d/2.txt', 'd/sub/3.txt']);
    for (const [p, c] of Object.entries(remote)) {
      expect(await t.vfs.readFile(S, p.replace(/^d\//, 'e/')), p).toBe(c);
    }
    expect(t.fetched.length).toBe(2);
  });

  it('ゴミ箱: 取り直してから入れる（ゴミ箱の中のファイルが読める）', async () => {
    const t = setup({ remote: { 'a.txt': 'A' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    t.loseContent('a.txt');

    await t.vfs.deleteFile(S, 'a.txt', {});
    expect(t.fetched).toEqual(['a.txt']);
    const trashed = t.nodeStore.getChildren(t.nodeAt('trash').id);
    expect(trashed.length).toBe(1);
    expect(await t.vfs.readFile(S, `trash/${trashed[0].name}`)).toBe('A');
    expect(t.fetched).toEqual(['a.txt']);
  });

  it('取り直せなければ動かさない（ESTUB）。ノードは元のパスに stub として残る', async () => {
    const t = setup({ mount: null });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    t.loseContent('a.txt');

    const e = await errorOf(t.vfs.rename(S, 'a.txt', 'b.txt', {}));
    expect(isVfsError(e) && e.code).toBe('ESTUB');
    expect(t.vfs.exists(S, 'b.txt')).toBe(false);
    expect(t.nodeAt('a.txt').meta.syncState).toBe('stub');
  });

  it('中身の在るファイルは、取り寄せない', async () => {
    const t = setup({ remote: { 'a.txt': 'R' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});

    await t.vfs.rename(S, 'a.txt', 'b.txt', {});
    expect(t.fetched).toEqual([]);
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('A');
  });
});

describe('1 件見つけたら、残りも見る（鍵の一覧を取るのは、欠けが見つかったときだけ）', () => {
  const until = async (cond: () => boolean, ms = 2000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timed out');
      await sleep(5);
    }
  };
  /** 残りの突き合わせが流れていない */
  const idle = (t: ReturnType<typeof setup>) => !(t.vfs as any)._missingSweep;
  /** 鍵の一覧を取った回数を数える。gate を渡すと、それが済むまで一覧を返さない */
  const countLists = (t: ReturnType<typeof setup>, gate?: Promise<void>) => {
    let n = 0;
    const orig = t.contentStore.getAllKeys.bind(t.contentStore);
    (t.contentStore as any).getAllKeys = async () => {
      n++;
      if (gate) await gate;
      return orig();
    };
    return () => n;
  };

  it('読みが 1 件を stub に直すと、ほかの鍵の無いノードも背後で stub になる。在るものには触れない・取り寄せない', async () => {
    const t = setup({ remote: { 'a.txt': 'A', 'd/b.txt': 'B', 'd/c.txt': 'C' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    await t.vfs.writeFile(S, 'd/b.txt', 'B', {});
    await t.vfs.writeFile(S, 'd/c.txt', 'C', {});
    await t.vfs.writeFile(S, 'd/keep.txt', 'K', {});
    const before = { b: t.nodeAt('d/b.txt'), c: t.nodeAt('d/c.txt'), keep: JSON.stringify(t.nodeAt('d/keep.txt')) };
    t.loseContent('a.txt');
    t.loseContent('d/b.txt');
    t.loseContent('d/c.txt');

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    await until(() => t.nodeAt('d/b.txt').meta.syncState === 'stub' && t.nodeAt('d/c.txt').meta.syncState === 'stub');
    await until(() => idle(t));

    expect(t.nodeAt('d/b.txt').contentRef).toBeUndefined();
    expect(t.nodeAt('d/b.txt').meta).toEqual({ ...before.b.meta, syncState: 'stub' });
    expect(t.nodeAt('d/c.txt').meta).toEqual({ ...before.c.meta, syncState: 'stub' });
    expect(JSON.stringify(t.nodeAt('d/keep.txt'))).toBe(before.keep);
    expect(t.fetched).toEqual(['a.txt']);
    // 直した後は、ふつうの stub（読めば取り直す）
    expect(await t.vfs.readFile(S, 'd/b.txt')).toBe('B');
  });

  it('欠けが無ければ、鍵の一覧は取らない（読み・書き・改名・複写・ゴミ箱）', async () => {
    const t = setup();
    const lists = countLists(t);
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    await t.vfs.rename(S, 'a.txt', 'b.txt', {});
    await t.vfs.copyFile(S, 'b.txt', 'c.txt', {});
    expect(await t.vfs.readFile(S, 'c.txt')).toBe('A');
    await t.vfs.deleteFile(S, 'b.txt', {});
    await sleep(20);
    expect(lists()).toBe(0);
  });

  it('流れている間に見つかった 2 件目では、もう 1 本は流さない。終わった後の新しい欠けでは、また流す', async () => {
    const t = setup({ remote: { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' } });
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const lists = countLists(t, gate);
    for (const p of ['a.txt', 'b.txt', 'c.txt']) await t.vfs.writeFile(S, p, p[0].toUpperCase(), {});
    t.loseContent('a.txt');
    t.loseContent('b.txt');

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('B');
    expect(lists()).toBe(1);
    open();
    await until(() => idle(t));
    expect(lists()).toBe(1);

    t.loseContent('c.txt');
    expect(await t.vfs.readFile(S, 'c.txt')).toBe('C');
    await until(() => idle(t));
    expect(lists()).toBe(2);
  });

  it('一覧に無いだけでは決めない: その鍵を見て、在れば直さない', async () => {
    const t = setup({ remote: { 'a.txt': 'A' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    await t.vfs.writeFile(S, 'keep.txt', 'K', {});
    const before = JSON.stringify(t.nodeAt('keep.txt'));
    // 一覧だけが欠けている（鍵そのものは在る）
    (t.contentStore as any).getAllKeys = async () => [];
    t.loseContent('a.txt');

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    await sleep(20);
    await until(() => idle(t));
    expect(JSON.stringify(t.nodeAt('keep.txt'))).toBe(before);
  });

  it('一覧が取れなくても、読みは通る。残りは、読まれたときに直る', async () => {
    const t = setup({ remote: { 'a.txt': 'A', 'b.txt': 'B' } });
    await t.vfs.writeFile(S, 'a.txt', 'A', {});
    await t.vfs.writeFile(S, 'b.txt', 'B', {});
    t.loseContent('a.txt');
    t.loseContent('b.txt');
    (t.contentStore as any).getAllKeys = async () => {
      throw new Error('OPFS List Keys Error: boom');
    };

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    await sleep(20);
    await until(() => idle(t));
    expect(t.nodeAt('b.txt').contentRef).toBeDefined();
    expect(await t.vfs.readFile(S, 'b.txt')).toBe('B');
  });

  it('流れている間に書き直されたファイルは、stub にしない（1 件ずつ、錠の中で確かめ直す）', async () => {
    const t = setup({ remote: { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' } });
    for (const p of ['a.txt', 'b.txt', 'c.txt']) await t.vfs.writeFile(S, p, p[0].toUpperCase(), {});
    t.loseContent('a.txt');
    const bKey = t.loseContent('b.txt');
    t.loseContent('c.txt');
    const exists = t.contentStore.exists.bind(t.contentStore);
    let rewrote = false;
    (t.contentStore as any).exists = async (ref: any) => {
      // 残りの突き合わせが b を見ている間に、c が書き直される
      if (ref.key === bKey && !rewrote) {
        rewrote = true;
        await t.vfs.writeFile(S, 'c.txt', 'NEW', { overwrite: true });
      }
      return exists(ref);
    };

    expect(await t.vfs.readFile(S, 'a.txt')).toBe('A');
    await until(() => t.nodeAt('b.txt').meta.syncState === 'stub');
    await until(() => idle(t));
    expect(rewrote).toBe(true);
    expect(t.nodeAt('c.txt').meta.syncState).not.toBe('stub');
    expect(await t.vfs.readFile(S, 'c.txt')).toBe('NEW');
    expect(t.fetched).toEqual(['a.txt']);
  });
});

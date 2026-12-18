import { describe, it, expect, afterEach, vi } from 'vitest';
import { NodeStore } from './NodeStore';
import type { VfsNode } from './types';

/**
 * src/core/vfs/NodeStoreGroupCommit.test.ts
 * 確定をまとめる（group commit）— T-1441
 *
 * 同期デーモンが stub を並べて出すと、確定（commitTransaction）が同時にたくさん来る。1 件ごとに
 * IndexedDB の取引を 1 つ開くと、取引の確定を待つだけで時間が過ぎる。そこで「取引が飛んでいる間に
 * 来た確定は、次の取引 1 つにまとめる」。押さえるのは:
 *  1. 飛んでいないときの確定は、それだけで 1 つの取引（今と同じ速さ）
 *  2. 飛んでいる間に来た分は、次の取引 1 つにまとまる
 *  3. メモリの更新と約束が果たされる順は、頼まれた順（同じノードは後の値）
 *  4. メモリは取引の完了まで変わらない（DB → メモリの順）
 *  5. 束が失敗したら 1 件ずつやり直し、悪い 1 件だけが断られる（その間に来た確定は後ろで待つ）
 *  6. 1 件だけの取引の失敗は断られる（中断だけで終わる取引・put が同期に投げる、も失敗に数える）
 *  7. 束の上限（ノード 500）。超える分は次の束へ。上限より大きい 1 件はそれだけで 1 つの取引
 *  8. totalSize・childrenIndex は、1 件ずつ確定した場合と同じ値
 *  9. clearAll・importIndex は同じ列に並ぶ仕切り: 先に頼まれた確定が全部終わってから、自分だけの取引で走る。
 *     メモリを空にするのは、仕切りの番が来た時。列が空なら今と同じ（呼んだその場で空にする）
 *
 * IndexedDB は手書きの偽物。取引は自動では終わらず、試験が作られた順に `settle()` する
 * （本物は、範囲の重なる readwrite の取引を作られた順に流す）。
 */

/** 束の上限（設計 §2.1。ノードの数） */
const GROUP_MAX = 500;

type Op = { op: 'put'; id: string; node: VfsNode } | { op: 'delete'; id: string } | { op: 'clear'; id?: undefined };

class FakeRequest {
  result: unknown = undefined;
  error: unknown = null;
  onsuccess: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
}

class FakeTx {
  ops: Op[] = [];
  requests: FakeRequest[] = [];
  state: 'open' | 'done' | 'failed' = 'open';
  error: unknown = null;
  oncomplete: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onabort: (() => void) | null = null;

  private world: FakeWorld;
  mode: string;

  constructor(world: FakeWorld, mode: string) {
    this.world = world;
    this.mode = mode;
  }

  objectStore() {
    const req = () => {
      const r = new FakeRequest();
      this.requests.push(r);
      return r;
    };
    return {
      put: (node: VfsNode) => {
        this.ensureOpen();
        if (this.world.throwOnPut.has(node.id)) throw new Error(`DataCloneError: ${node.id}`);
        this.ops.push({ op: 'put', id: node.id, node: structuredClone(node) });
        return req();
      },
      delete: (id: string) => {
        this.ensureOpen();
        this.ops.push({ op: 'delete', id });
        return req();
      },
      clear: () => {
        this.ensureOpen();
        this.ops.push({ op: 'clear' });
        return req();
      },
    };
  }

  private ensureOpen() {
    if (this.state !== 'open') throw new Error('TransactionInactiveError');
  }

  abort() {
    if (this.state !== 'open') throw new Error('InvalidStateError');
    this.state = 'failed';
    this.error = new Error('AbortError');
    setTimeout(() => this.onabort && this.onabort(), 0);
  }

  ids(): string[] {
    return this.ops.map((o) => (o.op === 'clear' ? '<clear>' : o.op === 'delete' ? `-${o.id}` : o.id));
  }

  /** 取引を終わらせる。world の決めに従って、確定するか失敗する */
  settle() {
    if (this.state !== 'open') return;
    const bad = this.ops.find((o) => o.id !== undefined && this.world.failOnCommit.has(o.id));
    const abortOnly = this.ops.find((o) => o.id !== undefined && this.world.abortOnCommit.has(o.id));
    if (bad) {
      // 要求の失敗: error が要求から取引へ上がり、その後に取引が中断される
      this.state = 'failed';
      const error = new Error(`ConstraintError: ${bad.id}`);
      this.error = error;
      this.onerror && this.onerror({ target: { error } });
      this.onabort && this.onabort();
      return;
    }
    if (abortOnly) {
      // 確定の時の中断（容量の超過など）: 要求は成功していて、abort だけが来る
      this.state = 'failed';
      this.error = new Error(`QuotaExceededError: ${abortOnly.id}`);
      this.onabort && this.onabort();
      return;
    }
    for (const o of this.ops) {
      if (o.op === 'clear') this.world.records.clear();
      else if (o.op === 'delete') this.world.records.delete(o.id);
      else this.world.records.set(o.id, o.node);
    }
    this.state = 'done';
    for (const r of this.requests) r.onsuccess && r.onsuccess({ target: r });
    this.oncomplete && this.oncomplete();
  }
}

class FakeWorld {
  records = new Map<string, VfsNode>();
  txs: FakeTx[] = [];
  throwOnPut = new Set<string>();
  failOnCommit = new Set<string>();
  abortOnCommit = new Set<string>();
  db = {
    objectStoreNames: { contains: () => true },
    close() {},
    transaction: (_stores: string[], mode: string) => {
      const tx = new FakeTx(this, mode);
      this.txs.push(tx);
      return tx;
    },
  };
  idb = {
    open: () => {
      const req: { onsuccess?: (e: unknown) => void } = {};
      setTimeout(() => req.onsuccess && req.onsuccess({ target: { result: this.db } }), 0);
      return req;
    },
  };
  open(): FakeTx[] {
    return this.txs.filter((t) => t.state === 'open');
  }
  writeTxs(): FakeTx[] {
    return this.txs.filter((t) => t.mode === 'readwrite');
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** 開いている取引を、作られた順に 1 つずつ終わらせる。何も開かなくなるまで */
async function drain(w: FakeWorld): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    await tick();
    const open = w.open();
    if (open.length === 0) {
      await tick();
      if (w.open().length === 0) return;
      continue;
    }
    open[0].settle();
  }
  throw new Error('drain: 取引が終わらない');
}

function file(id: string, parentId: string | null, name = id, size = 1, stub = false): VfsNode {
  return {
    id,
    name,
    parentId,
    kind: 'file',
    flags: { isSystem: false, isTrashed: false },
    meta: { size, createdAt: 0, updatedAt: 0, version: 1, ...(stub ? { syncState: 'stub' as const } : {}) },
    acl: { owner: { type: 'user', id: 'u' }, rules: [] },
  } as unknown as VfsNode;
}

function dir(id: string, parentId: string | null, name = id): VfsNode {
  return { ...file(id, parentId, name, 0), kind: 'directory' } as VfsNode;
}

const originalIdb = (globalThis as any).indexedDB;

async function setup(): Promise<{ w: FakeWorld; store: NodeStore }> {
  const w = new FakeWorld();
  (globalThis as any).indexedDB = w.idb;
  const store = new NodeStore();
  await tick();
  await tick();
  return { w, store };
}

/** 約束の結末を、決まった順に記録する */
function track(log: string[], name: string, p: Promise<unknown>): Promise<void> {
  return p.then(
    () => {
      log.push(`${name}:ok`);
    },
    () => {
      log.push(`${name}:ng`);
    },
  );
}

describe('NodeStore — 確定をまとめる（T-1441）', () => {
  afterEach(() => {
    (globalThis as any).indexedDB = originalIdb;
    vi.restoreAllMocks();
  });

  it('1. 飛んでいないときの確定は、それだけで 1 つの取引', async () => {
    const { w, store } = await setup();
    const p = store.commitTransaction([file('a', null), file('b', null)], ['x']);
    await tick();
    expect(w.writeTxs()).toHaveLength(1);
    expect(w.txs[0].ops.filter((o) => o.op === 'put')).toHaveLength(2);
    expect(w.txs[0].ops.filter((o) => o.op === 'delete')).toHaveLength(1);
    w.txs[0].settle();
    await p;
    expect(w.writeTxs()).toHaveLength(1);
    expect(store.getNode('a')).toBeDefined();
  });

  it('2. 飛んでいる間に来た n 件は、次の取引 1 つにまとまる', async () => {
    const { w, store } = await setup();
    const p1 = store.commitTransaction([file('a', null)], []);
    await tick();
    expect(w.writeTxs()).toHaveLength(1);
    const rest = ['b', 'c', 'd'].map((id) => store.commitTransaction([file(id, null)], []));
    await tick();
    expect(w.writeTxs()).toHaveLength(1);
    w.txs[0].settle();
    await tick();
    expect(w.writeTxs()).toHaveLength(2);
    expect(w.txs[1].ids()).toEqual(['b', 'c', 'd']);
    w.txs[1].settle();
    await Promise.all([p1, ...rest]);
    expect(w.writeTxs()).toHaveLength(2);
  });

  it('3. メモリの更新と約束の順は頼まれた順。同じノードを 2 回 put した束では後の値が残る', async () => {
    const { w, store } = await setup();
    const order: string[] = [];
    const ps = [
      track(order, '1', store.commitTransaction([dir('D', null)], [])),
      track(order, '2', store.commitTransaction([file('x', 'D', 'v1', 10)], [])),
      track(order, '3', store.commitTransaction([file('x', 'D', 'v2', 20)], [])),
      track(order, '4', store.commitTransaction([file('y', 'D')], [])),
      track(order, '5', store.commitTransaction([], ['y'])),
    ];
    await drain(w);
    await Promise.all(ps);
    expect(order).toEqual(['1:ok', '2:ok', '3:ok', '4:ok', '5:ok']);
    expect(store.getNode('x')!.name).toBe('v2');
    expect(store.getChildId('D', 'v2')).toBe('x');
    expect(store.getChildId('D', 'v1')).toBeUndefined();
    expect(store.getNode('y')).toBeUndefined();
    expect(store.getTotalSize()).toBe(20);
    expect(w.records.get('x')!.name).toBe('v2');
    expect(w.records.has('y')).toBe(false);
  });

  it('4. メモリは取引が完了するまで変わらない', async () => {
    const { w, store } = await setup();
    const p1 = store.commitTransaction([file('a', null)], []);
    await tick();
    const p2 = store.commitTransaction([file('b', null)], []);
    await tick();
    expect(store.getNode('a')).toBeUndefined();
    expect(store.getNode('b')).toBeUndefined();
    w.open()[0].settle();
    await p1;
    expect(store.getNode('a')).toBeDefined();
    expect(store.getNode('b')).toBeUndefined();
    await tick();
    expect(store.getNode('b')).toBeUndefined();
    w.open()[0].settle();
    await p2;
    expect(store.getNode('b')).toBeDefined();
  });

  it('5. 束が失敗したら 1 件ずつやり直す: 悪い 1 件だけが断られ、やり直しの間に来た確定はその後に入る', async () => {
    const { w, store } = await setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    w.failOnCommit.add('bad');
    const log: string[] = [];
    const ps = [track(log, 'h', store.commitTransaction([file('h', null)], []))];
    await tick();
    ps.push(track(log, 'a', store.commitTransaction([file('a', null)], [])));
    ps.push(track(log, 'bad', store.commitTransaction([file('bad', null)], [])));
    ps.push(track(log, 'c', store.commitTransaction([file('c', null)], [])));
    await tick();
    w.open()[0].settle(); // h
    await tick();
    expect(w.open()[0].ids()).toEqual(['a', 'bad', 'c']);
    w.open()[0].settle(); // 束が失敗する
    await tick();
    // やり直しの最中に来た確定
    ps.push(track(log, 'd', store.commitTransaction([file('d', null)], [])));
    await drain(w);
    await Promise.all(ps);
    expect(log).toEqual(['h:ok', 'a:ok', 'bad:ng', 'c:ok', 'd:ok']);
    expect(w.writeTxs().map((t) => t.ids().join(','))).toEqual(['h', 'a,bad,c', 'a', 'bad', 'c', 'd']);
    for (const id of ['h', 'a', 'c', 'd']) expect(store.getNode(id)).toBeDefined();
    expect(store.getNode('bad')).toBeUndefined();
    expect([...w.records.keys()].sort()).toEqual(['a', 'c', 'd', 'h']);
    // 失敗の記録は、断った仕事ごとに 1 回
    expect(err.mock.calls.filter((c) => String(c[0]).includes('[NodeStore] Transaction failed:'))).toHaveLength(1);
  });

  it('5b. 束の中で put が同期に投げても、1 件ずつやり直して悪い 1 件だけが断られる', async () => {
    const { w, store } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    w.throwOnPut.add('bad');
    const log: string[] = [];
    const ps = [track(log, 'h', store.commitTransaction([file('h', null)], []))];
    await tick();
    ps.push(track(log, 'a', store.commitTransaction([file('a', null)], [])));
    ps.push(track(log, 'bad', store.commitTransaction([file('bad', null)], [])));
    ps.push(track(log, 'c', store.commitTransaction([file('c', null)], [])));
    await drain(w);
    await Promise.all(ps);
    expect(log).toEqual(['h:ok', 'a:ok', 'bad:ng', 'c:ok']);
    for (const id of ['h', 'a', 'c']) expect(store.getNode(id)).toBeDefined();
    expect(store.getNode('bad')).toBeUndefined();
    expect([...w.records.keys()].sort()).toEqual(['a', 'c', 'h']);
  });

  it('6. 1 件だけの取引の失敗は断られ、メモリは変わらない（要求の失敗・中断だけ・put が投げる）', async () => {
    const { w, store } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const p0 = store.commitTransaction([file('x', null, 'x', 5)], []);
    await drain(w);
    await p0;

    w.failOnCommit.add('x');
    const p1 = store.commitTransaction([file('x', null, 'x2', 50)], []);
    const r1 = expect(p1).rejects.toBeTruthy(); // 断られる前に受け手を付ける
    await drain(w);
    await r1;
    expect(w.writeTxs()).toHaveLength(2); // やり直さない
    w.failOnCommit.clear();

    w.abortOnCommit.add('x');
    const p2 = store.commitTransaction([file('x', null, 'x3', 60)], []);
    const r2 = expect(p2).rejects.toBeTruthy(); // 断られる前に受け手を付ける
    await drain(w);
    await r2;
    w.abortOnCommit.clear();

    w.throwOnPut.add('y');
    const p3 = store.commitTransaction([file('z', null), file('y', null)], []);
    const r3 = expect(p3).rejects.toBeTruthy(); // 断られる前に受け手を付ける
    await drain(w);
    await r3;

    expect(store.getNode('x')!.name).toBe('x');
    expect(store.getTotalSize()).toBe(5);
    expect(store.getNode('y')).toBeUndefined();
    expect(store.getNode('z')).toBeUndefined();
    expect([...w.records.keys()]).toEqual(['x']);
    expect(w.records.get('x')!.name).toBe('x');
  });

  it('7. 束の上限: 超える列は複数の取引に分かれ（順は保つ）、上限より大きい 1 件はそれだけで 1 つ', async () => {
    const { w, store } = await setup();
    const expected: string[] = ['h'];
    const ps: Promise<void>[] = [store.commitTransaction([file('h', null)], [])];
    await tick();
    for (let i = 0; i < 600; i++) {
      ps.push(store.commitTransaction([file(`m${i}`, null)], []));
      expected.push(`m${i}`);
    }
    const big = Array.from({ length: 700 }, (_, i) => file(`b${i}`, null));
    ps.push(store.commitTransaction(big, []));
    expected.push(...big.map((n) => n.id));
    for (let i = 0; i < 3; i++) {
      ps.push(store.commitTransaction([file(`t${i}`, null)], []));
      expected.push(`t${i}`);
    }
    await drain(w);
    await Promise.all(ps);
    expect(w.writeTxs().map((t) => t.ops.length)).toEqual([1, GROUP_MAX, 100, 700, 3]);
    expect(w.writeTxs().flatMap((t) => t.ids())).toEqual(expected);
    expect(store.getNodeCount()).toBe(1 + 600 + 700 + 3);
  });

  it('8. totalSize・childrenIndex は、1 件ずつ確定した場合と同じ値', async () => {
    const steps: [VfsNode[], string[]][] = [
      [[dir('D', null)], []],
      [[file('f1', 'D', 'f1', 100)], []],
      [[file('f2', 'D', 'f2', 50, true)], []], // stub は数えない
      [[file('f3', null, 'f3', 30)], []],
      [[file('f1', 'D', 'f1', 200)], []], // 大きさが変わる
      [[file('f3', 'D', 'f3b', 30)], []], // 移動と改名
      [[], ['f2']],
      [[file('f4', 'D', 'f4', 10), file('f5', null, 'f5', 7)], []],
      [[], ['f4']],
      [[file('f2', 'D', 'f2', 40)], []], // stub だったものが実体を持って戻る
    ];

    // 1 件ずつ（待ってから次）
    const s = await setup();
    for (const [puts, dels] of steps) {
      const p = s.store.commitTransaction(puts, dels);
      await drain(s.w);
      await p;
    }

    // 並べて（先頭が飛んでいる間に全部を頼む）
    const g = await setup();
    const ps = steps.map(([puts, dels]) => g.store.commitTransaction(puts, dels));
    await drain(g.w);
    await Promise.all(ps);
    expect(g.w.writeTxs().length).toBeLessThan(steps.length);

    const view = (st: NodeStore) => ({
      total: st.getTotalSize(),
      count: st.getNodeCount(),
      root: st
        .getChildren(null)
        .map((n) => n.name)
        .sort(),
      inD: st
        .getChildren('D')
        .map((n) => n.name)
        .sort(),
      f3b: st.getChildId('D', 'f3b'),
      f3AtRoot: st.getChildId(null, 'f3'),
    });
    expect(view(g.store)).toEqual(view(s.store));
    // 値でも: 200 (f1) + 30 (f3b) + 7 (f5) + 40 (f2)
    expect(view(g.store)).toEqual({
      total: 277,
      count: 5,
      root: ['D', 'f5'],
      inD: ['f1', 'f2', 'f3b'],
      f3b: 'f3',
      f3AtRoot: undefined,
    });
  });

  it('9. clearAll は仕切り: 先に頼まれた確定が全部終わってから自分だけの取引で走り、メモリはその番で空になる', async () => {
    const { w, store } = await setup();
    const p0 = store.commitTransaction([file('X', null, 'X', 3)], []);
    await drain(w);
    await p0;

    const log: string[] = [];
    const ps = [track(log, 'A', store.commitTransaction([file('A', null)], []))];
    await tick(); // A が飛んでいる
    ps.push(track(log, 'B', store.commitTransaction([file('B', null)], [])));
    ps.push(track(log, 'clear', store.clearAll()));
    // まだ番が来ていない: メモリは空にならない
    expect(store.getNode('X')).toBeDefined();
    ps.push(track(log, 'C', store.commitTransaction([file('C', null)], [])));
    await drain(w);
    await Promise.all(ps);

    expect(log).toEqual(['A:ok', 'B:ok', 'clear:ok', 'C:ok']);
    expect(w.writeTxs().map((t) => t.ids().join(','))).toEqual(['X', 'A', 'B', '<clear>', 'C']);
    expect([...w.records.keys()]).toEqual(['C']);
    for (const id of ['X', 'A', 'B']) expect(store.getNode(id)).toBeUndefined();
    expect(store.getNode('C')).toBeDefined();
  });

  it('9b. 列が空のときの clearAll は今と同じ: 呼んだその場でメモリを空にし、clear の取引を 1 つ開く', async () => {
    const { w, store } = await setup();
    const p0 = store.commitTransaction([file('X', null)], []);
    await drain(w);
    await p0;
    const p = store.clearAll();
    expect(store.getNode('X')).toBeUndefined();
    await drain(w);
    await p;
    expect(w.writeTxs().map((t) => t.ids().join(','))).toEqual(['X', '<clear>']);
    expect(w.records.size).toBe(0);
  });

  it('9c. importIndex も仕切り: 先の確定 → clear → 取り込み → 後の確定 の順', async () => {
    const { w, store } = await setup();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const p0 = store.commitTransaction([file('X', null)], []);
    await drain(w);
    await p0;

    const log: string[] = [];
    const ps = [track(log, 'A', store.commitTransaction([file('A', null)], []))];
    await tick();
    ps.push(track(log, 'B', store.commitTransaction([file('B', null)], [])));
    const json = JSON.stringify([dir('I', null), file('I1', 'I', 'I1', 9)]);
    ps.push(track(log, 'import', store.importIndex(json)));
    ps.push(track(log, 'C', store.commitTransaction([file('C', null, 'C', 1)], [])));
    await drain(w);
    await Promise.all(ps);

    expect(log).toEqual(['A:ok', 'B:ok', 'import:ok', 'C:ok']);
    expect(w.writeTxs().map((t) => t.ids().join(','))).toEqual(['X', 'A', 'B', '<clear>', 'I,I1', 'C']);
    expect([...w.records.keys()].sort()).toEqual(['C', 'I', 'I1']);
    for (const id of ['X', 'A', 'B']) expect(store.getNode(id)).toBeUndefined();
    expect(store.getChildId('I', 'I1')).toBe('I1');
    expect(store.getNode('C')).toBeDefined();
    expect(store.getTotalSize()).toBe(10);
  });
});

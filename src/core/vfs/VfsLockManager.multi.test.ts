/**
 * src/core/vfs/VfsLockManager.multi.test.ts
 * 複数のパスを取る錠（acquireMultiple）の試験（T-1431）。
 *
 * 決まり: 取り手は、呼ばれたその場で自分の全部のパスを予約する。待つのは、先に予約した
 * 関係する取り手（同じパス・祖先・子孫）だけ。待ちの向きは呼ばれた順に沿うので、輪にならない。
 */

import { describe, it, expect } from 'vitest';
import { VfsLockManager } from './VfsLockManager';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 時間内に終われば 'SETTLED'、終わらなければ 'TIMEOUT' */
const within = (p: Promise<unknown>, ms = 1000): Promise<'SETTLED' | 'TIMEOUT'> =>
  Promise.race([p.then(() => 'SETTLED' as const), sleep(ms).then(() => 'TIMEOUT' as const)]);

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const mapSize = (lm: VfsLockManager) => (lm as any).locks.size as number;

describe('VfsLockManager.acquireMultiple', () => {
  it('does not deadlock when an ancestor is acquired right after a two-path acquire (same tick)', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];

    // rename / copy / restore の形: 同じフォルダの 2 つのパス
    const two = lm.acquireMultiple(['p/a.json', 'p/a (Conflicted Copy).json'], async () => {
      await sleep(5);
      order.push('two-path');
    });
    // 再帰の ACL・フォルダの操作の形: その祖先
    const ancestor = lm.acquire('p', async () => {
      await sleep(5);
      order.push('ancestor');
    });

    expect(await within(Promise.all([two, ancestor]))).toBe('SETTLED');

    // 配下に後から来る、ふつうの書き込み
    const later = lm.acquire('p/other.json', async () => {
      order.push('later-write');
    });
    expect(await within(later)).toBe('SETTLED');

    expect(order).toEqual(['two-path', 'ancestor', 'later-write']);
    expect(mapSize(lm)).toBe(0);
  });

  it('does not deadlock when the ancestor arrives while the two-path acquire is still waiting', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const writer = lm.acquire('p/a.json', async () => {
      order.push('writer:enter');
      await g.wait;
      order.push('writer:exit');
    });
    const two = lm.acquireMultiple(['p/a.json', 'p/b.json'], async () => {
      order.push('two-path');
    });
    const ancestor = lm.acquire('p', async () => {
      order.push('ancestor');
    });

    await sleep(10);
    expect(order).toEqual(['writer:enter']);

    g.open();
    expect(await within(Promise.all([writer, two, ancestor]))).toBe('SETTLED');
    expect(order).toEqual(['writer:enter', 'writer:exit', 'two-path', 'ancestor']);
    expect(mapSize(lm)).toBe(0);
  });

  it('reserves every path at call time: later acquires of either path wait, unrelated paths do not', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const two = lm.acquireMultiple(['a/x', 'b/y'], async () => {
      order.push('two:enter');
      await g.wait;
      order.push('two:exit');
    });
    const second = lm.acquire('b/y', async () => {
      order.push('second-path');
    });
    const first = lm.acquire('a/x', async () => {
      order.push('first-path');
    });
    const unrelated = lm.acquire('c/z', async () => {
      order.push('unrelated');
    });

    await sleep(10);
    expect(order).toEqual(['two:enter', 'unrelated']);

    g.open();
    expect(await within(Promise.all([two, second, first, unrelated]))).toBe('SETTLED');
    expect(order).toEqual(['two:enter', 'unrelated', 'two:exit', 'second-path', 'first-path']);
  });

  it('waits for a holder of any of its paths, whatever the position in the list', async () => {
    for (const paths of [
      ['a/x', 'b/y'],
      ['b/y', 'a/x'],
    ]) {
      const lm = new VfsLockManager();
      const order: string[] = [];
      const g = gate();

      const holder = lm.acquire('b/y', async () => {
        order.push('holder:enter');
        await g.wait;
        order.push('holder:exit');
      });
      const two = lm.acquireMultiple(paths, async () => {
        order.push('two-path');
      });

      await sleep(10);
      expect(order).toEqual(['holder:enter']);

      g.open();
      expect(await within(Promise.all([holder, two]))).toBe('SETTLED');
      expect(order).toEqual(['holder:enter', 'holder:exit', 'two-path']);
    }
  });

  it('serializes overlapping multi-path acquires in call order', async () => {
    const lm = new VfsLockManager();
    const order: number[] = [];

    const run = (id: number, paths: string[]) =>
      lm.acquireMultiple(paths, async () => {
        order.push(id);
        await sleep(3);
        order.push(-id);
      });

    const all = Promise.all([run(1, ['a', 'b']), run(2, ['b', 'c']), run(3, ['c', 'a'])]);
    expect(await within(all)).toBe('SETTLED');
    expect(order).toEqual([1, -1, 2, -2, 3, -3]);
    expect(mapSize(lm)).toBe(0);
  });

  it('holds an ancestor and its descendant from the same list for the whole task', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const both = lm.acquireMultiple(['data', 'data/backup'], async () => {
      order.push('both:enter');
      await g.wait;
      order.push('both:exit');
    });
    const sibling = lm.acquire('data/other.txt', async () => {
      order.push('below');
    });

    await sleep(10);
    expect(order).toEqual(['both:enter']);

    g.open();
    expect(await within(Promise.all([both, sibling]))).toBe('SETTLED');
    expect(order).toEqual(['both:enter', 'both:exit', 'below']);
  });

  it('releases every path when the task throws', async () => {
    const lm = new VfsLockManager();

    await expect(
      lm.acquireMultiple(['a/x', 'b/y'], async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(mapSize(lm)).toBe(0);
    expect(await within(lm.acquireMultiple(['b/y', 'a/x'], async () => 'ok'))).toBe('SETTLED');
  });

  it('runs the task with no paths', async () => {
    const lm = new VfsLockManager();
    expect(await lm.acquireMultiple([], async () => 'ran')).toBe('ran');
    expect(mapSize(lm)).toBe(0);
  });
});

/* ---------------- 乱数の並行 ---------------- */

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** a は b を覆う（同じか、祖先。根 '' は全部の祖先） */
const covers = (a: string, b: string) => a === '' || a === b || b.startsWith(a + '/');
const related = (a: string, b: string) => covers(a, b) || covers(b, a);
const overlap = (xs: string[], ys: string[]) => xs.some((x) => ys.some((y) => related(x, y)));

/** この試験が使うパスの集まり（狭い木に寄せて、重なりを多くする） */
const POOL = ['', 'p', 'p/a', 'p/a/x', 'p/b', 'q', 'q/c', 'r'];

describe('VfsLockManager: random schedule', () => {
  it.each([1, 2, 3, 4, 5])(
    'seed %i: everything settles, related holders never overlap, related acquires enter in call order',
    async (seed) => {
      const rnd = mulberry32(seed);
      const pick = () => POOL[Math.floor(rnd() * POOL.length)];
      const lm = new VfsLockManager();

      const N = 200;
      const paths: string[][] = [];
      const enter: number[] = new Array(N).fill(-1);
      const exit: number[] = new Array(N).fill(-1);
      const active = new Map<number, string[]>();
      const violations: string[] = [];
      const jobs: Promise<void>[] = [];
      let clock = 0;

      for (let i = 0; i < N; i++) {
        const r = rnd();
        const mine = Array.from({ length: r < 0.5 ? 1 : r < 0.85 ? 2 : 3 }, pick);
        paths.push(mine);
        const hold = Math.floor(rnd() * 3);

        const task = async () => {
          enter[i] = clock++;
          for (const [other, theirs] of active) {
            if (overlap(mine, theirs)) violations.push(`#${i} [${mine}] entered while #${other} [${theirs}] held`);
          }
          active.set(i, mine);
          if (hold > 0) await sleep(hold);
          else await Promise.resolve();
          active.delete(i);
          exit[i] = clock++;
        };

        jobs.push(mine.length === 1 && rnd() < 0.5 ? lm.acquire(mine[0], task) : lm.acquireMultiple(mine, task));
        // 到着をばらけさせる（同じ tick に続けて来る場合と、間が空く場合の両方）
        if (rnd() < 0.3) await sleep(Math.floor(rnd() * 2));
      }

      expect(await within(Promise.all(jobs), 6000)).toBe('SETTLED');
      expect(violations).toEqual([]);

      const outOfOrder: string[] = [];
      for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
          if (overlap(paths[i], paths[j]) && !(exit[i] < enter[j]))
            outOfOrder.push(`#${i} [${paths[i]}] / #${j} [${paths[j]}]`);
        }
      }
      expect(outOfOrder).toEqual([]);
      expect(mapSize(lm)).toBe(0);
    },
    12000,
  );
});

/* ---------------- 根のパス ---------------- */

describe('VfsLockManager: the root path', () => {
  it('acquire("") waits for an operation in flight below it', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const below = lm.acquire('data/x.txt', async () => {
      order.push('below:enter');
      await g.wait;
      order.push('below:exit');
    });
    const root = lm.acquire('', async () => {
      order.push('root');
    });

    await sleep(10);
    expect(order).toEqual(['below:enter']);

    g.open();
    expect(await within(Promise.all([below, root]))).toBe('SETTLED');
    expect(order).toEqual(['below:enter', 'below:exit', 'root']);
    expect(mapSize(lm)).toBe(0);
  });

  it('an operation below waits while the root is held', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const root = lm.acquire('', async () => {
      order.push('root:enter');
      await g.wait;
      order.push('root:exit');
    });
    const below = lm.acquire('data/deep/y.txt', async () => {
      order.push('below');
    });

    await sleep(10);
    expect(order).toEqual(['root:enter']);

    g.open();
    expect(await within(Promise.all([root, below]))).toBe('SETTLED');
    expect(order).toEqual(['root:enter', 'root:exit', 'below']);
  });

  it('a multi-path acquire that includes the root holds everything', async () => {
    const lm = new VfsLockManager();
    const order: string[] = [];
    const g = gate();

    const both = lm.acquireMultiple(['', 'data/x.txt'], async () => {
      order.push('both:enter');
      await g.wait;
      order.push('both:exit');
    });
    const elsewhere = lm.acquire('other/z.txt', async () => {
      order.push('elsewhere');
    });

    await sleep(10);
    expect(order).toEqual(['both:enter']);

    g.open();
    expect(await within(Promise.all([both, elsewhere]))).toBe('SETTLED');
    expect(order).toEqual(['both:enter', 'both:exit', 'elsewhere']);
    expect(mapSize(lm)).toBe(0);
  });
});

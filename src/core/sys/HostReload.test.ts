import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HostReload, HOST_RELOAD_KEY, MIN_UPTIME_MS, type HostReloadDeps } from './HostReload';

/**
 * src/core/sys/HostReload.test.ts
 * ゲストが頼むホストの読み直し（MetaOS.host.reload。T-1440）の判定。
 *
 *   1. 断る場合は例外。読み直しは起きず、控えも残らない
 *   2. 受けたら控えを書いて知らせ、ルートのエンジンが空いてから（会話を保存してから）1 回だけ読み直す
 *   3. maxWaitSec を過ぎたら取りやめる: 控えを消し、起こさないターンを 1 つ置く
 *   4. 読み直しの後の起動で、控えを消してからターンを 1 つ置く。起こすかは控えの wake のとおり
 *
 * エンジンは偽物（本物との組は HostReload.engine.test.ts）。
 */

const ROOT = { pid: 'viewer', engine: 'root' };

function world(over: Partial<HostReloadDeps> = {}, stored: Record<string, string> = {}) {
  const data = new Map(Object.entries(stored));
  /** 起きたことの順 */
  const log: string[] = [];
  const store = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
      log.push('note');
    },
    removeItem: (k: string) => {
      if (data.delete(k)) log.push('remove');
    },
  };
  const state = { busy: false, scheduled: false, inFlight: false };
  const listeners: Record<string, Array<() => void>> = {};
  const emit = (event: string) => (listeners[event] ?? []).forEach((cb) => cb());
  const posts: Array<{ role: string; content: any; meta: any }> = [];
  const reload = vi.fn(() => void log.push('reload'));
  const flush = vi.fn(async () => void log.push('flush'));
  const notify = vi.fn((_message: string) => {});
  const deps: HostReloadDeps = {
    allowed: () => true,
    store: () => store,
    now: () => Date.now(),
    reload,
    flush,
    notify,
    version: '2.27.0',
    root: {
      id: 'root',
      engine: {
        status: () => ({ busy: state.busy, scheduled: state.scheduled }),
        hasToolsInFlight: () => state.inFlight,
        settled: async () => {},
      },
      on: (event, cb) => void (listeners[event] ??= []).push(cb),
      post: async (role, content, meta) => {
        posts.push({ role, content, meta });
        log.push('post');
      },
    },
    ...over,
  };
  const hostReload = new HostReload(deps);
  /** 起動を終え、60 秒の線を越える */
  const ready = async () => {
    hostReload.onBooted();
    await vi.advanceTimersByTimeAsync(MIN_UPTIME_MS);
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { hostReload, data, log, state, emit, posts, reload, flush, notify, ready, settle };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T03:00:00.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HostReload: 断る', () => {
  const untouched = async (w: ReturnType<typeof world>) => {
    await vi.advanceTimersByTimeAsync(700_000);
    expect(w.reload).not.toHaveBeenCalled();
    expect(w.data.size).toBe(0);
    expect(w.notify).not.toHaveBeenCalled();
    expect(w.posts).toEqual([]);
  };

  it.each([undefined, false, 'true', 1])('設定が true でなければ断る（%j）', async (value) => {
    const w = world({ allowed: () => value });
    await w.ready();
    expect(() => w.hostReload.request(ROOT, {})).toThrow(/preferences\.allowGuestReload/);
    await untouched(w);
  });

  it.each(['e1', null])('ルートのエンジンに仕えていなければ断る（%j）', async (engine) => {
    const w = world();
    await w.ready();
    expect(() => w.hostReload.request({ pid: 'sub_app', engine }, {})).toThrow(/root engine/);
    await untouched(w);
  });

  it('起動の終わりから 60 秒たっていなければ、あと何秒かを添えて断る', async () => {
    const w = world();
    w.hostReload.onBooted();
    await vi.advanceTimersByTimeAsync(17_500);
    expect(() => w.hostReload.request(ROOT, {})).toThrow(/43 s/);
    await vi.advanceTimersByTimeAsync(MIN_UPTIME_MS - 17_500 - 1);
    expect(() => w.hostReload.request(ROOT, {})).toThrow(/1 s/);
    await untouched(w);
  });

  it('起動が終わっていなければ、どれだけたっていても断る（遅い起動で線が抜けない）', async () => {
    const w = world();
    await vi.advanceTimersByTimeAsync(MIN_UPTIME_MS * 5);
    expect(() => w.hostReload.request(ROOT, {})).toThrow(/60 s/);
    await untouched(w);
  });

  it('線の長さは引数で変えられる', async () => {
    const w = world({ minUptimeMs: 1000 });
    w.hostReload.onBooted();
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.hostReload.request(ROOT, {})).toEqual({ ok: true, pending: true });
  });

  it('依頼がもう 1 つ待っていれば断る。先の依頼と控えはそのまま', async () => {
    const w = world();
    await w.ready();
    w.state.busy = true;
    w.hostReload.request(ROOT, { note: 'first' });
    const before = w.data.get(HOST_RELOAD_KEY);
    expect(() => w.hostReload.request({ pid: 'other', engine: 'root' }, { note: 'second' })).toThrow(
      /already pending.*viewer/,
    );
    expect(w.data.get(HOST_RELOAD_KEY)).toBe(before);
    expect(w.notify).toHaveBeenCalledTimes(1);
    w.state.busy = false;
    w.emit('loop_stop');
    await w.settle();
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    [null, /opts/],
    ['x', /opts/],
    [[], /opts/],
    [{ wake: 'yes' }, /wake/],
    [{ note: 5 }, /note/],
    [{ note: 'x'.repeat(501) }, /note.*500/],
    [{ maxWaitSec: '10' }, /maxWaitSec/],
    [{ maxWaitSec: 0 }, /maxWaitSec/],
    [{ maxWaitSec: Number.NaN }, /maxWaitSec/],
    [{ maxWaitSec: 601 }, /maxWaitSec.*600/],
  ])('引数の型・長さが合わなければ断る（%#）', async (opts, message) => {
    const w = world();
    await w.ready();
    expect(() => w.hostReload.request(ROOT, opts)).toThrow(message);
    await untouched(w);
  });

  it('控えを書けなければ断る', async () => {
    const w = world({
      store: () => {
        throw new Error('denied');
      },
    });
    await w.ready();
    expect(() => w.hostReload.request(ROOT, {})).toThrow(/sessionStorage/);
    await untouched(w);
  });
});

describe('HostReload: 受けて、空いてから読み直す', () => {
  it('空いているとき: すぐ返り、会話を保存してから 1 回読み直す。控えと通知が在る', async () => {
    const w = world();
    await w.ready();
    const requestedAt = new Date().toISOString();
    expect(w.hostReload.request(ROOT, { wake: true, note: 'apply 2.27.0' })).toEqual({ ok: true, pending: true });
    expect(w.reload).not.toHaveBeenCalled(); // 返事より先には読み直さない
    expect(w.notify.mock.calls).toEqual([['Reload requested by viewer. The page reloads when the agent is idle.']]);
    await w.settle();
    expect(w.log).toEqual(['note', 'flush', 'reload']);
    expect(JSON.parse(w.data.get(HOST_RELOAD_KEY)!)).toEqual({
      v: 1,
      requestedAt,
      pid: 'viewer',
      wake: true,
      note: 'apply 2.27.0',
      fromVersion: '2.27.0',
    });
    // 時間切れの時計は止まっている。ページが消えるまでの間に知らせが来ても、2 度目は無い
    w.emit('loop_stop');
    await vi.advanceTimersByTimeAsync(700_000);
    expect(w.reload).toHaveBeenCalledTimes(1);
    expect(w.posts).toEqual([]);
  });

  it('opts を省けば wake: false・note: 空', async () => {
    const w = world();
    await w.ready();
    w.hostReload.request(ROOT, undefined);
    expect(JSON.parse(w.data.get(HOST_RELOAD_KEY)!)).toMatchObject({ wake: false, note: '' });
  });

  it.each(['busy', 'scheduled', 'inFlight'] as const)('%s の間は読み直さず、空いた知らせで 1 回', async (flag) => {
    const w = world();
    await w.ready();
    w.state[flag] = true;
    w.hostReload.request(ROOT, {});
    await vi.advanceTimersByTimeAsync(30_000);
    w.emit('loop_stop'); // 知らせは来たが、まだ空いていない
    w.emit('turn_end');
    await w.settle();
    expect(w.reload).not.toHaveBeenCalled();
    w.state[flag] = false;
    w.emit('turn_end');
    w.emit('loop_stop');
    await w.settle();
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it('会話を保存している間にエンジンが動き出したら、次に空くまで待つ', async () => {
    let finishFlush: () => void = () => {};
    const w = world({ flush: () => new Promise<void>((resolve) => (finishFlush = resolve)) });
    await w.ready();
    w.hostReload.request(ROOT, {});
    await w.settle();
    w.state.busy = true;
    finishFlush();
    await w.settle();
    expect(w.reload).not.toHaveBeenCalled();
    w.state.busy = false;
    w.emit('loop_stop');
    await w.settle();
    finishFlush();
    await w.settle();
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it('会話の保存に失敗しても読み直す', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world({ flush: async () => Promise.reject(new Error('idb')) });
    await w.ready();
    w.hostReload.request(ROOT, {});
    await w.settle();
    expect(w.reload).toHaveBeenCalledTimes(1);
  });
});

describe('HostReload: 時間切れ', () => {
  it.each([
    [{}, 120],
    [{ maxWaitSec: 5 }, 5],
    [{ maxWaitSec: 600 }, 600],
  ])('%j: 空かなければ取りやめ、控えを消し、起こさないターンを 1 つ置く', async (opts, sec) => {
    const w = world();
    await w.ready();
    w.state.busy = true;
    w.hostReload.request(ROOT, opts);
    await vi.advanceTimersByTimeAsync(sec * 1000 - 1);
    expect(w.posts).toEqual([]);
    expect(w.data.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.data.size).toBe(0);
    expect(w.posts).toEqual([
      {
        role: 'system',
        content: `<event type="host_reload_cancelled">\nThe page reload requested by viewer was cancelled: the agent was not idle within ${sec} s.\n</event>`,
        meta: { type: 'event_log', eventType: 'host_reload_cancelled', trigger_llm: false },
      },
    ]);
    w.state.busy = false;
    w.emit('loop_stop');
    await vi.advanceTimersByTimeAsync(700_000);
    expect(w.reload).not.toHaveBeenCalled();
    expect(w.posts).toHaveLength(1);
  });

  it('時計が遅れて（裏のタブ）、期限の後に空いた知らせが先に来ても、読み直さずに取りやめる', async () => {
    let at = Date.now();
    const w = world({ now: () => at });
    w.hostReload.onBooted();
    at += MIN_UPTIME_MS;
    w.state.busy = true;
    w.hostReload.request(ROOT, { maxWaitSec: 10 });
    at += 10_000; // タイマーはまだ鳴っていない
    w.state.busy = false;
    w.emit('loop_stop');
    await w.settle();
    expect(w.reload).not.toHaveBeenCalled();
    expect(w.data.size).toBe(0);
    expect(w.posts).toHaveLength(1);
  });

  it('取りやめた後は、もう一度頼める', async () => {
    const w = world();
    await w.ready();
    w.state.busy = true;
    w.hostReload.request(ROOT, { maxWaitSec: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    w.state.busy = false;
    expect(w.hostReload.request(ROOT, {})).toEqual({ ok: true, pending: true });
    await w.settle();
    expect(w.reload).toHaveBeenCalledTimes(1);
  });
});

describe('HostReload: 読み直しの後の起動', () => {
  const note = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      v: 1,
      requestedAt: '2026-12-22T02:59:00.000Z',
      pid: 'viewer',
      wake: false,
      note: '',
      fromVersion: '2.27.0',
      ...over,
    });

  it.each([true, false])('控えを消してからターンを 1 つ置く（wake: %j → trigger_llm）', async (wake) => {
    const w = world({}, { [HOST_RELOAD_KEY]: note({ wake, fromVersion: '2.26.0', note: 'apply 2.27.0' }) });
    w.hostReload.onBooted();
    await w.settle();
    expect(w.log).toEqual(['remove', 'post']);
    expect(w.data.size).toBe(0);
    expect(w.posts).toEqual([
      {
        role: 'system',
        content:
          '<event type="host_reloaded">\n' +
          'The page was reloaded. Requested by viewer at 2026-12-22T02:59:00.000Z.\n' +
          'OS version: 2.26.0 → 2.27.0\n' +
          'Note: apply 2.27.0\n' +
          '</event>',
        meta: { type: 'event_log', eventType: 'host_reloaded', trigger_llm: wake },
      },
    ]);
  });

  it('版が同じなら 1 つだけ書き、覚え書きが無ければその行は無い', async () => {
    const w = world({}, { [HOST_RELOAD_KEY]: note() });
    w.hostReload.onBooted();
    await w.settle();
    expect(w.posts[0].content).toBe(
      '<event type="host_reloaded">\n' +
        'The page was reloaded. Requested by viewer at 2026-12-22T02:59:00.000Z.\n' +
        'OS version: 2.27.0\n' +
        '</event>',
    );
  });

  it('控えが無ければ何も置かない', async () => {
    const w = world();
    w.hostReload.onBooted();
    await w.settle();
    expect(w.log).toEqual([]);
  });

  it.each([
    ['JSON でない', '{'],
    ['null', 'null'],
    ['版が違う', note({ v: 2 })],
    ['欄の型が違う', note({ pid: 5 })],
    ['欄が無い', JSON.stringify({ v: 1 })],
  ])('壊れた控え（%s）は、消して何も置かない', async (_name, raw) => {
    const w = world({}, { [HOST_RELOAD_KEY]: raw });
    w.hostReload.onBooted();
    await w.settle();
    expect(w.data.size).toBe(0);
    expect(w.posts).toEqual([]);
  });

  it('sessionStorage が使えなくても、起動を止めない', () => {
    const w = world({
      store: () => {
        throw new Error('denied');
      },
    });
    expect(() => w.hostReload.onBooted()).not.toThrow();
    expect(w.posts).toEqual([]);
  });
});

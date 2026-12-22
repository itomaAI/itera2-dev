import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HostReload } from './HostReload';
import { createEngineBundle } from '../control/EngineBundle';
import { ROOT_ENGINE_ID } from '../control/Engine';
import { ToolRegistry } from '../control/ToolRegistry';
import { HistoryManager } from '../state/HistoryManager';
import { Translator } from '../cognitive/Translator';

/**
 * src/core/sys/HostReload.engine.test.ts
 * 本物のエンジンの束と組んで、「空いた」を正しく言えるかを見る（T-1440）。
 * loop_stop は回の中（まだ running）で出るので、知らせの中で status() を見るだけでは空いたことにならない。
 * また、連続実行の上限で止まった後に返った道具の結果では、loop_stop が出ない。
 * 道具を待たずに起きる方針（realtime）では、次の束を投げると、前の束の返っていない道具が status() から見えなくなる。
 */

const DEBOUNCE = 1500;

function world(outputs: string[], preferences: Record<string, unknown> = {}) {
  const registry = new ToolRegistry(undefined, { record: () => {} } as any);
  registry.registerSystemTool('sys', 'System', {
    name: 'finish',
    description: 'f',
    impl: async () => ({ log: 'stopped', trigger_llm: false, halt_loop: true }),
  });
  registry.registerSystemTool('sys', 'System', {
    name: 'yield',
    description: 'y',
    impl: async () => ({ log: 'yielded', trigger_llm: false }),
  });
  for (const [name, ms] of [
    ['instant', 0],
    ['quick', 100],
    ['slow', 20_000],
  ] as const) {
    registry.registerSystemTool('sys', 'System', {
      name,
      description: name,
      impl: async () => {
        await new Promise((r) => setTimeout(r, ms));
        return { log: `${name} done`, trigger_llm: true };
      },
    });
  }
  const history = new HistoryManager();
  const root = createEngineBundle({
    id: ROOT_ENGINE_ID,
    role: 'root',
    history,
    vfs: {} as any,
    configManager: { get: () => preferences } as any,
    translator: new Translator(),
    registry,
    fs: {} as any,
    conversation: {
      reset: vi.fn(),
      putAttachment: vi.fn(),
      current: async () => null,
      currentId: () => null,
    } as any,
    contextLimit: async () => null,
    wakePolicy: 'realtime',
    wakeDebounceMs: DEBOUNCE,
  });
  const generate = vi.fn(async (_m: any, onChunk: (c: string) => void) => {
    await new Promise((r) => setTimeout(r, 1000));
    onChunk(outputs.shift() ?? '<finish />');
  });
  root.engine.projector = { createContext: async () => [] } as any;
  root.engine.llm = { generateStream: generate } as any;
  /** 読み直した瞬間のエンジンの状態と、会話の役割の並び */
  const reloads: Array<{ status: any; roles: string[] }> = [];
  const data = new Map<string, string>();
  const hostReload = new HostReload({
    allowed: () => true,
    store: () => ({
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    }),
    now: () => Date.now(),
    reload: () => reloads.push({ status: root.engine.status(), roles: history.get().map((t) => t.role) }),
    flush: async () => {},
    notify: () => {},
    version: '1.0.0',
    root,
    minUptimeMs: 0,
  });
  hostReload.onBooted();
  const request = (opts: object = {}) => hostReload.request({ pid: 'viewer', engine: ROOT_ENGINE_ID }, opts);
  return { root, history, generate, reloads, request };
}

const IDLE = { running: false, busy: false, outstandingTools: 0, scheduled: false };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HostReload と本物のエンジン', () => {
  it('何もしていなければ、すぐ読み直す', async () => {
    const w = world([]);
    w.request();
    await advance(0);
    expect(w.reloads).toEqual([{ status: IDLE, roles: [] }]);
  });

  it('起床の予約 → 生成 → 道具 → 次の回 → finish、の全部が終わってから 1 回', async () => {
    const w = world(['<quick />\n<yield />', '<finish />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    w.request(); // 予約の間に頼む
    await advance(60_000);
    expect(w.generate).toHaveBeenCalledTimes(2);
    expect(w.reloads).toEqual([{ status: IDLE, roles: ['user', 'model', 'system', 'model', 'system'] }]);
  });

  it('道具の結果を待っている間は読み直さない（AI が道具の中から頼んだ場合も、その回が終わってから）', async () => {
    const w = world(['<slow />\n<yield />', '<finish />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(DEBOUNCE + 1000 + 500);
    expect(w.root.engine.status()).toMatchObject({ running: false, outstandingTools: 1 });
    w.request();
    await advance(15_000);
    expect(w.reloads).toEqual([]);
    await advance(30_000);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
    expect(w.generate).toHaveBeenCalledTimes(2);
  });

  it('生成の間に届いた発言は、読み直しの前に読まれる（loop_stop の直後に予約が続く）', async () => {
    const w = world(['<finish />', '<finish />']);
    await w.root.post('user', 'one', { trigger_llm: true });
    await advance(DEBOUNCE + 500); // 生成の最中
    w.request();
    await w.root.post('user', 'two', { trigger_llm: true });
    await advance(60_000);
    expect(w.generate).toHaveBeenCalledTimes(2);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });

  it('前の束の道具が返らないまま次の回が finish で終わっても、その結果が返って読まれるまで待つ', async () => {
    const w = world(['<quick />\n<slow />\n<yield />', '<finish />', '<finish />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    w.request();
    await advance(15_000);
    // quick の結果で起きて finish まで済んだ。slow はまだ走っているが、status() には出ない
    expect(w.generate).toHaveBeenCalledTimes(2);
    expect(w.root.engine.status()).toEqual(IDLE);
    expect(w.reloads).toEqual([]);
    await advance(30_000);
    expect(w.generate).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(w.history.get())).toContain('slow done');
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });

  it('道具の途中で止められたら、始まっていた道具が返ったところで読み直す（始めなかった道具は待たない）', async () => {
    const w = world(['<quick />\n<slow />\n<slow />\n<yield />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(DEBOUNCE + 1000 + 10); // quick だけが始まっている（2 本目は 50ms 後）
    w.request();
    w.root.stop();
    await advance(50);
    expect(w.reloads).toEqual([]);
    await advance(100);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });

  it('始まった道具がもう返っていて、始めなかった道具だけが残る間に止められても、読み直す（始めなかった道具は知らせを出さない）', async () => {
    const w = world(['<instant />\n<slow />\n<slow />\n<yield />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(DEBOUNCE + 1000 + 10); // instant は返った。残りは 50ms おきに始まるはずだった
    expect(w.root.engine.status().outstandingTools).toBe(3);
    w.request();
    w.root.stop();
    await advance(5000);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });

  it('道具の口が同期に投げても、走っている道具として残らない', async () => {
    const w = world(['<quick />', '<finish />']);
    const execute = w.root.tools.execute;
    (w.root.tools as any).execute = (action: any, context: any) => {
      if (action.type === 'quick') throw new Error('sync');
      return execute(action, context);
    };
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(60_000);
    expect(w.generate).toHaveBeenCalledTimes(2);
    expect(w.root.engine.hasToolsInFlight()).toBe(false);
  });

  it('利用者が止めたら、止まりきってから読み直す', async () => {
    const w = world(['<quick />\n<yield />']);
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(DEBOUNCE + 500);
    w.request();
    w.root.stop();
    await advance(5000);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });

  it('連続実行の上限で止まった後、最後の道具の結果が返ったところで読み直す（loop_stop は出ない）', async () => {
    // quick の結果が、slow を待たずに次の回を起こし（realtime）、その回が上限で止まる。slow はまだ返っていない
    const w = world(['<quick />\n<slow />\n<yield />'], { maxContinuousTools: 1 });
    const stops: string[] = [];
    w.root.on('loop_stop', (d: any) => stops.push(d.reason));
    await w.root.post('user', 'go', { trigger_llm: true });
    await advance(10_000);
    expect(stops).toEqual(['max_tools']);
    expect(w.root.engine.status()).toMatchObject({ busy: true, outstandingTools: 1 });
    w.request();
    await advance(5000);
    expect(w.reloads).toEqual([]);
    await advance(20_000);
    expect(stops).toEqual(['max_tools']);
    expect(w.reloads).toHaveLength(1);
    expect(w.reloads[0].status).toEqual(IDLE);
  });
});

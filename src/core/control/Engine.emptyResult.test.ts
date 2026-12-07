/**
 * src/core/control/Engine.emptyResult.test.ts
 * Itera OS v2: 文も添付も無い結果も、その道具の <tool_output> として届く（T-1392）
 *
 * 背景:
 *   投影（buildToolPromptNodes）は log も media も無い枠を <tool_output> に組まない。
 *   空のディレクトリへの list_files は log が空文字だったので、その道具の結果だけがモデルに届かなかった
 *   （システムプロンプトの「頼んだ道具 1 つにつき tool_output が 1 つ」に反する）。
 *   守りたいのは:
 *     1. 空文字を返した道具・何も返さなかった道具の枠に NO_OUTPUT_LOG が入り、<tool_output> に組まれる
 *     2. ほかの欄（trigger_llm・halt_loop・ui）は変わらない。文や添付の在る結果には触らない
 *     3. 投影の規則は変えていない（空の結果が積まれている古いターンの文は、前と同じ）
 *     4. 投影のあとに返った空の結果も、新しいターンで届く
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Engine, NO_OUTPUT_LOG, PENDING_LOG, TurnType, withVisibleLog } from './Engine';
import { Translator } from '../cognitive/Translator';
import { buildToolPromptNodes } from '../cognitive/PromptContentBuilder';

/* eslint-disable @typescript-eslint/no-explicit-any */
function run(outputs: string[], execute: (action: any) => Promise<any>) {
  const turns: any[] = [];
  const subscribers: Function[] = [];
  const notify = (payload: any) => subscribers.forEach((cb) => cb(payload));
  const history = {
    on: (_event: string, cb: Function) => {
      subscribers.push(cb);
      return () => {};
    },
    get: () => turns,
    append: (role: string, content: any, meta: any) => {
      const turn = { id: `t${turns.length}`, timestamp: 0, role, content, meta: { ...meta } };
      turns.push(turn);
      notify({ type: 'append', turn });
      return turn;
    },
    update: (id: string, content: any, meta: any) => {
      const turn = turns.find((t) => t.id === id);
      if (!turn) return null;
      if (content !== undefined) turn.content = content;
      turn.meta = { ...turn.meta, ...meta };
      notify({ type: 'update', turn });
      return turn;
    },
  };
  const registry = {
    getRegisteredToolNames: () => ['list_files', 'get_time', 'slow', 'yield'],
    execute: vi.fn(execute),
  };
  let call = 0;
  const llm = {
    generateStream: vi.fn(async (_m: any, onChunk: (c: string) => void) => {
      onChunk(outputs[Math.min(call++, outputs.length - 1)]);
    }),
  };
  const engine = new Engine(
    { history, vfs: {}, configManager: { get: () => ({}) } } as any,
    { createContext: async () => [] } as any,
    llm as any,
    new Translator(),
    registry as any,
    {},
    'realtime',
    1500,
  );
  return { engine, turns, llm };
}

const go = async (h: ReturnType<typeof run>) => {
  await h.engine.injectUserTurn('go');
  await vi.advanceTimersByTimeAsync(1600);
  await vi.advanceTimersByTimeAsync(500);
};
const toolTurns = (h: ReturnType<typeof run>) =>
  h.turns.filter((t) => t.role === 'system' && t.meta.type === TurnType.TOOL_EXECUTION && Array.isArray(t.content));
const emitted = (turn: any) =>
  buildToolPromptNodes(turn)
    .filter((n) => n.shouldEmit)
    .map((n) => n.text);

describe('withVisibleLog (T-1392)', () => {
  it('gives a result with neither log nor media the no-output text, and keeps every other field', () => {
    expect(withVisibleLog({ log: '', ui: '📂 Listed 0 files', trigger_llm: false, halt_loop: true })).toEqual({
      log: NO_OUTPUT_LOG,
      ui: '📂 Listed 0 files',
      trigger_llm: false,
      halt_loop: true,
    });
    expect(withVisibleLog({}).log).toBe(NO_OUTPUT_LOG);
    expect(withVisibleLog({ error: true }).error).toBe(true);
  });

  it('leaves a result with text or media as it is (the same object)', () => {
    const text = { log: 'a.md' };
    const media = { log: '', media: { path: 'x.png' } as any };
    expect(withVisibleLog(text)).toBe(text);
    expect(withVisibleLog(media)).toBe(media);
  });
});

describe('Engine: an empty tool result still reaches the prompt (T-1392)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('one <tool_output> per requested tool, also when a tool returns an empty string or nothing', async () => {
    const h = run(['<list_files path="empty" />\n<get_time />\n<slow />\n<yield />'], async (action) => {
      if (action.type === 'list_files') return { log: '', ui: '📂 Listed 0 files' };
      if (action.type === 'slow') return undefined;
      return { log: `ok ${action.type}`, trigger_llm: false };
    });
    await go(h);

    const turn = toolTurns(h)[0];
    expect(turn.content).toHaveLength(4);
    const byType = (type: string) => turn.content.find((e: any) => e.actionType === type).output;
    expect(byType('list_files')).toEqual({ log: NO_OUTPUT_LOG, ui: '📂 Listed 0 files' });
    // 何も返さなかった道具は、前と同じく起こさない結果のまま（文だけが入る）
    expect(byType('slow')).toEqual({ log: NO_OUTPUT_LOG, trigger_llm: false });
    expect(byType('get_time').log).toBe('ok get_time');

    const texts = emitted(turn);
    expect(texts).toHaveLength(4);
    expect(texts[0]).toBe(
      `<tool_output tool="list_files" status="success" param_path="empty">\n${NO_OUTPUT_LOG}\n</tool_output>`,
    );
    expect(texts[2]).toBe(`<tool_output tool="slow" status="success">\n${NO_OUTPUT_LOG}\n</tool_output>`);
  });

  it('does not change the projection rule: an old frame stored with an empty log is still not emitted', () => {
    // この直しの前に積まれたターン（空の結果がそのまま入っている）。もう送った文なので、組み方を変えない
    const old = {
      id: 'old',
      timestamp: 0,
      role: 'system',
      meta: { type: TurnType.TOOL_EXECUTION },
      content: [
        { actionType: 'list_files', originalIndex: 0, params: { path: 'empty' }, output: { log: '', ui: '📂' } },
        { actionType: 'get_time', originalIndex: 1, params: {}, output: { log: 'now' } },
      ],
    };
    expect(emitted(old)).toEqual(['<tool_output tool="get_time" status="success">\nnow\n</tool_output>']);
  });

  it('an empty result that returns after the next projection arrives in a new turn, and the sent frame stays [Pending]', async () => {
    let release: (v: any) => void = () => {};
    const h = run(['<slow />\n<get_time />', '<finish />'], async (action) => {
      if (action.type === 'slow') return new Promise((resolve) => (release = resolve));
      if (action.type === 'finish') return { log: 'done', halt_loop: true };
      return { log: 'now' };
    });
    await go(h); // get_time が返って起き、次の投影で束が閉じる
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.llm.generateStream.mock.calls.length).toBeGreaterThanOrEqual(2);

    release({ log: '' });
    await vi.advanceTimersByTimeAsync(100);

    const [first, ...rest] = toolTurns(h);
    const frame = first.content.find((e: any) => e.actionType === 'slow').output;
    expect(frame.log).toBe(PENDING_LOG);
    expect(frame.pending).toBe(true);
    const late = rest.find((t) => t.content.some((e: any) => e.actionType === 'slow'));
    expect(late).toBeTruthy();
    expect(late.content[0].output.log).toBe(
      `[Late result of the tool dispatched in an earlier turn]\n${NO_OUTPUT_LOG}`,
    );
    expect(emitted(late)).toHaveLength(1);
  });
});

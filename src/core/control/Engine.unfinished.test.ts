import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Engine, UNFINISHED_TURN_LIMIT } from './Engine';
import { Translator } from '../cognitive/Translator';
import { HistoryManager } from '../state/HistoryManager';

/**
 * 終わっていないターン（T-1396）。
 *
 *   - 終端タグが 1 つも無いターンは、知らせを置いて、もう 1 度書かせる（以前は、結果に起こすものが無ければ黙って止まった）。
 *   - 走らせる道具の無い <yield /> には、道具を頼むか <finish /> で終えるように伝えて、起こす。
 *   - 知らせだけを理由に続いたターンが UNFINISHED_TURN_LIMIT 回になったら、起こすのをやめる。
 */

const HALT = { log: 'stopped', trigger_llm: false, halt_loop: true };
const RESULTS: Record<string, any> = {
  report: { log: 'Displayed message to user.', trigger_llm: false },
  yield: { log: 'Handed over control to system.', trigger_llm: false },
  set_timer: { log: 'Timer set.', trigger_llm: false },
  breathe: { log: 'Deep breath taken.', trigger_llm: true },
  finish: HALT,
  ask: HALT,
  halting_tool: HALT,
  read: { log: 'content' },
};

function harness(outputs: string[], policy: 'realtime' | 'batch' = 'realtime') {
  const history = new HistoryManager();
  /** 遅い道具（<slow id="…" />）の結果を返す口 */
  const slow: Record<string, (r: any) => void> = {};
  const generateStream = vi.fn(async (_m: any, onChunk: (c: string) => void) => {
    onChunk(outputs.shift() ?? '<finish />');
  });
  const tools = {
    getRegisteredToolNames: () => [...Object.keys(RESULTS), 'slow'],
    execute: vi.fn(async (action: any) => {
      if (action.type === 'slow') return new Promise((resolve) => (slow[action.params.id] = resolve));
      return RESULTS[action.type] ?? { log: `Unknown Tool: <${action.type}>`, error: true };
    }),
  };
  const engine = new Engine(
    { history, vfs: {}, configManager: { get: () => ({}) } } as any,
    { createContext: vi.fn(async () => []) } as any,
    { generateStream } as any,
    new Translator(),
    tools as any,
    {},
    policy,
    10,
    'e1',
  );
  const stops: string[] = [];
  engine.on('loop_stop', (d: any) => stops.push(d.reason));
  const systemTexts = () =>
    history
      .get()
      .filter((t) => t.role === 'system' && typeof t.content === 'string')
      .map((t) => ({ text: t.content as string, wakes: t.meta.trigger_llm === true }));
  return {
    engine,
    history,
    generateStream,
    tools,
    slow,
    stops,
    say: (text: string) => engine.injectUserTurn(text),
    run: (ms = 1000) => vi.advanceTimersByTimeAsync(ms),
    noTerminal: () => systemTexts().filter((t) => t.text.includes('did not end with a terminal tag')),
    idleYield: () => systemTexts().filter((t) => t.text.includes('but it requested no tool')),
    leaks: () => systemTexts().filter((t) => t.text.includes('raw text outside of valid tags')),
    alerts: () => systemTexts().filter((t) => t.text.includes('turns in a row were not finished')),
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('終端タグの無いターン: 知らせを置いて、終えるように求める', () => {
  it('タグの外の文だけ: 警告と知らせを読んで、次の回で書き直す（以前はここで止まった）', async () => {
    const h = harness(['I will check the file first.', '<report>ok</report>\n<finish />']);
    await h.say('go');
    await h.run();

    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.leaks()).toHaveLength(1);
    expect(h.noTerminal()).toHaveLength(1);
    expect(h.noTerminal()[0].wakes).toBe(true);
    expect(h.noTerminal()[0].text).toContain('Nothing in it could be carried out.');
    expect(h.noTerminal()[0].text).toContain('end with <finish /> if nothing is left to do');
    // 止まるのは、finish で終えた 2 回目の後だけ
    expect(h.stops).toEqual(['idle']);
    expect(h.history.get().map((t) => t.role)).toEqual(['user', 'model', 'system', 'system', 'model', 'system']);
  });

  it('空の出力も同じ', async () => {
    const h = harness(['', '<finish />']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.noTerminal()).toHaveLength(1);
  });

  it('report だけで終端が無い: report は実行され、返りきった所で起こす', async () => {
    const h = harness(['<report>done</report>', '<finish />']);
    await h.say('go');
    await h.run();

    expect(h.tools.execute.mock.calls.map((c: any) => c[0].type)).toEqual(['report', 'finish']);
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    // 道具が在るときは、知らせ自身は起こさない（束を追い越さない）。起こすのは返りきった枠
    expect(h.noTerminal()).toEqual([expect.objectContaining({ wakes: false })]);
    expect(h.noTerminal()[0].text).toContain('The closed tags in it were carried out as usual.');
  });

  it('結果が自分で起こす道具（read）なら、起きるのは 1 度。知らせは一緒に読まれる', async () => {
    const h = harness(['<read path="a.txt" />', '<finish />']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.noTerminal()).toHaveLength(1);
  });

  it('止める道具（halt）が在れば、起こさない', async () => {
    const h = harness(['<halting_tool />']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(1);
    expect(h.noTerminal()).toHaveLength(1);
    expect(h.stops).toEqual(['idle']);
  });

  it('終端タグで終えたターンには、何も置かない', async () => {
    const h = harness(['<breathe />', '<read path="a.txt" />\n<yield />', '<ask>which one?</ask>']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(3);
    expect(h.noTerminal()).toEqual([]);
    expect(h.idleYield()).toEqual([]);
  });
});

describe('走らせる道具の無い <yield />: 警告して起こす', () => {
  it('memo と yield だけ: 道具を頼むか finish で終えるように伝える', async () => {
    const h = harness(['<memo>thinking about it</memo>\n<yield />', '<finish />']);
    await h.say('go');
    await h.run();

    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.idleYield()).toHaveLength(1);
    expect(h.idleYield()[0].text).toContain('request the tool and then <yield />');
    expect(h.idleYield()[0].text).toContain('If there is nothing to do, end with <finish />.');
    expect(h.stops).toEqual(['idle']);
  });

  it('タグの外の文と yield: タグの外の文の警告と、yield の警告の両方を読んで起きる', async () => {
    const h = harness(['Let me look at the file.\n<yield />', '<finish />']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.leaks()).toHaveLength(1);
    expect(h.idleYield()).toHaveLength(1);
  });

  it("'batch' の方針でも起きる", async () => {
    const h = harness(['<memo>m</memo>\n<yield />', '<finish />'], 'batch');
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.idleYield()).toHaveLength(1);
  });

  it('頼んだものが在れば警告しない: report・set_timer と yield は、いままでどおり待つ', async () => {
    for (const turn of ['<report>progress</report>\n<yield />', '<set_timer delay="30" />\n<yield />']) {
      const h = harness([turn]);
      await h.say('go');
      await h.run();
      expect(h.generateStream).toHaveBeenCalledTimes(1);
      expect(h.idleYield()).toEqual([]);
      expect(h.stops).toEqual(['idle']);
    }
  });

  it('未定義のタグと yield: その失敗の結果が起こす。yield の警告は重ねない', async () => {
    const h = harness(['<no_such_tool />\n<yield />', '<finish />']);
    await h.say('go');
    await h.run();
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.idleYield()).toEqual([]);
  });

  it('前に頼んだ道具の結果がまだ届いていない間の yield は、それを待つ yield。警告しない', async () => {
    const h = harness([
      '<slow id="a" />\n<read path="a.txt" />\n<yield />',
      '<memo>waiting for the slow one</memo>\n<yield />',
      '<memo>nothing more</memo>\n<yield />',
      '<finish />',
    ]);
    await h.say('go');
    await h.run();
    // read の結果で起き、遅い道具を待つ yield で止まっている
    expect(h.generateStream).toHaveBeenCalledTimes(2);
    expect(h.idleYield()).toEqual([]);

    h.slow.a({ log: 'slow result' });
    await h.run();
    // 遅い結果で起きた 3 回目の yield は、もう待つものが無い: 警告されて 4 回目へ
    expect(h.generateStream).toHaveBeenCalledTimes(4);
    expect(h.idleYield()).toHaveLength(1);
  });
});

describe(`知らせだけを理由に続いたターンが ${UNFINISHED_TURN_LIMIT} 回で、起こすのをやめる`, () => {
  it('タグの外の文だけを書き続ける: 3 回目で止まり、利用者に見える alert を 1 つ置く。次の発言で解ける', async () => {
    const h = harness(['only prose 1', 'only prose 2', 'only prose 3', 'only prose 4', '<finish />']);
    await h.say('go');
    await h.run(5000);

    expect(h.generateStream).toHaveBeenCalledTimes(UNFINISHED_TURN_LIMIT);
    expect(h.noTerminal().map((t) => t.wakes)).toEqual([true, true, false]);
    expect(h.alerts()).toHaveLength(1);
    expect(h.alerts()[0].text).toContain('Send a message in this chat to resume.');
    // 警告を積んで止まる回は、回の終わりと、そのあとの評価の両方が idle を出す（前からの形）。ほかの理由では止まっていない
    expect(new Set(h.stops)).toEqual(new Set(['idle']));

    await h.say('please use the tags');
    await h.run(5000);
    // 数え直し: 4 回目（文だけ）は起こされ、5 回目が finish
    expect(h.generateStream).toHaveBeenCalledTimes(5);
    expect(h.alerts()).toHaveLength(1);
  });

  it('道具の無い yield が続く場合も同じ', async () => {
    const h = harness(Array.from({ length: 6 }, () => '<memo>m</memo>\n<yield />'));
    await h.say('go');
    await h.run(5000);
    expect(h.generateStream).toHaveBeenCalledTimes(UNFINISHED_TURN_LIMIT);
    expect(h.alerts()).toHaveLength(1);
  });

  it('道具の結果で続いているターンは数えない: 終端タグを書かないが働いているモデルは止めない', async () => {
    const h = harness([...Array.from({ length: 6 }, () => '<read path="a.txt" />'), '<finish />']);
    await h.say('go');
    await h.run(5000);
    expect(h.generateStream).toHaveBeenCalledTimes(7);
    expect(h.noTerminal()).toHaveLength(6);
    expect(h.alerts()).toEqual([]);
  });

  it('終えたターンが挟まれば、数え直す', async () => {
    const h = harness(['prose', 'prose', '<read path="a.txt" />\n<yield />', 'prose', 'prose', '<finish />']);
    await h.say('go');
    await h.run(5000);
    expect(h.generateStream).toHaveBeenCalledTimes(6);
    expect(h.alerts()).toEqual([]);
  });
});

describe('Engine.unfinishedTurnNotice', () => {
  it('終端タグが在って、頼んだものが在れば null', () => {
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'yield' }, ['read', 'yield'], false)).toBe(null);
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'finish' }, ['finish'], false)).toBe(null);
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'breathe' }, ['breathe'], false)).toBe(null);
    // 相手の無い </ask> も終端（投げるものは無い）
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'ask' }, [], false)).toBe(null);
  });

  it('yield だけ: 届いていない結果が在れば null、無ければ警告', () => {
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'yield' }, ['yield'], true)).toBe(null);
    expect(Engine.unfinishedTurnNotice({ terminalTag: 'yield' }, ['yield'], false)).toContain('<finish />');
  });

  it('終端タグが無ければ、届いていない結果が在っても知らせる', () => {
    expect(Engine.unfinishedTurnNotice({ terminalTag: null }, ['read'], true)).toContain('not finished');
    expect(Engine.unfinishedTurnNotice({}, [], false)).toContain('not finished');
  });
});

import { describe, it, expect, vi } from 'vitest';
import { EventOrchestrator } from './EventOrchestrator';

/**
 * 欄からの送信を受けたとき（itera2-dev #53。試験はミャク楽の物を持ってきた・T-1439）。
 *
 * `silent` のときは `injectUserTurn(…, { trigger_llm: false })` で置くだけにし、処理中の印を出さない。
 * `silent` でなければ前のまま: 印を出してから、起こす形（第 2 引数なし）で置く。
 *
 * EventOrchestrator のコンストラクタは OS の部品一式を要求する。ここで見たいのは送信の分かれ道だけなので、
 * prototype から起こして、`_handleChatSend` が触る依存だけを与える（ChatPanel.test.ts の makePanel と同じ型）。
 */

function makeOrchestrator() {
  const calls: string[] = [];
  const injectUserTurn = vi.fn(async () => {
    calls.push('inject');
  });
  const setProcessing = vi.fn(() => {
    calls.push('processing');
  });
  const o: any = Object.create(EventOrchestrator.prototype);
  o.commands = { tryDispatch: vi.fn(async (text: string) => ({ handled: false, text })) };
  o.sessionManager = { currentMediaDir: () => 'system/temp/sessions/s1' };
  o.engine = { injectUserTurn };
  o.desktop = { panels: { chat: { setProcessing } }, getActivePrincipal: () => ({}) };
  o.vfs = { writeFile: vi.fn() };
  return { o, injectUserTurn, setProcessing, calls };
}

describe('EventOrchestrator: 欄からの送信と silent', () => {
  it('silent のときは trigger_llm: false で置き、処理中の印を出さない', async () => {
    const { o, injectUserTurn, setProcessing } = makeOrchestrator();
    await o._handleChatSend('置くだけ', [], [], { silent: true });
    expect(injectUserTurn).toHaveBeenCalledTimes(1);
    expect(injectUserTurn).toHaveBeenCalledWith([{ text: '置くだけ' }], { trigger_llm: false });
    expect(setProcessing).not.toHaveBeenCalled();
  });

  it('silent でなければ前のまま: 印を出してから、起こす形で置く', async () => {
    const { o, injectUserTurn, setProcessing, calls } = makeOrchestrator();
    await o._handleChatSend('ふつう', [], [], {});
    expect(setProcessing).toHaveBeenCalledWith(true);
    expect(injectUserTurn).toHaveBeenCalledTimes(1);
    expect(injectUserTurn.mock.calls[0]).toEqual([[{ text: 'ふつう' }]]);
    expect(calls).toEqual(['processing', 'inject']);
  });

  it('opts を省いても前のまま（起こす）', async () => {
    const { o, injectUserTurn, setProcessing } = makeOrchestrator();
    await o._handleChatSend('省略', [], []);
    expect(setProcessing).toHaveBeenCalledWith(true);
    expect(injectUserTurn.mock.calls[0]).toEqual([[{ text: '省略' }]]);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChatPanel } from './ChatPanel';
import indexHtml from '../../../index.html?raw';

/**
 * 欄からの「置くだけ」の送信（itera2-dev #53。試験はミャク楽の物を持ってきた・T-1439）。
 *
 * Ctrl+Shift+Enter と、Shift を押しながらの送信ボタンは、`send` に `{ silent: true }` を渡す。
 * Ctrl+Enter とふつうの送信ボタンは `silent` が偽（起こす）。受け取った側（EventOrchestrator）が
 * `silent` のときだけ起こさずに置く（EventOrchestratorSilentSend.test.ts）。
 */

function mount(): void {
  const m = /<body[^>]*>([\s\S]*)<\/body>/.exec(indexHtml);
  if (!m) throw new Error('index.html に body が無い');
  document.body.innerHTML = m[1];
}

const input = () => document.getElementById('chat-input') as HTMLTextAreaElement;
const sendBtn = () => document.getElementById('btn-send') as HTMLElement;

function setup() {
  mount();
  const panel = new ChatPanel();
  const send = vi.fn();
  panel.on('send', send);
  input().value = 'こんにちは';
  return send;
}

const key = (init: KeyboardEventInit) =>
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
const click = (init: MouseEventInit = {}) =>
  sendBtn().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));

describe('ChatPanel: 置くだけの送信（silent）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('Ctrl+Shift+Enter は silent: true で送る', () => {
    const send = setup();
    key({ ctrlKey: true, shiftKey: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('こんにちは');
    expect(send.mock.calls[0][3]).toEqual({ silent: true });
    expect(input().value).toBe('');
  });

  it('Shift を押しながら送信ボタンは silent: true で送る', () => {
    const send = setup();
    click({ shiftKey: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][3]).toEqual({ silent: true });
  });

  it('Ctrl+Enter は silent が偽（起こす送信）', () => {
    const send = setup();
    key({ ctrlKey: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][3]?.silent).toBeFalsy();
  });

  it('ふつうの送信ボタンは silent が偽（起こす送信）', () => {
    const send = setup();
    click();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][3]?.silent).toBeFalsy();
  });

  it('Ctrl なしの Enter・Shift+Enter では送らない（改行のまま）', () => {
    const send = setup();
    key({});
    key({ shiftKey: true });
    expect(send).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import bridgeSource from './guest_bridge.js?raw';

/**
 * src/api/guest_bridge.lang.test.ts
 * <html lang> の追随（syncLang。P-0046 / T-0545）。
 *   - lang を自分で書いていない文書には、OS の UI の言語（appearance.locale）を入れる
 *   - ホストの口（sys:get_config）が答えなくても、既定の言語（Itera は 'en'）で続ける（T-1439。ミャク楽と同じ形）
 * jsdom では parent === window なので、ホストの代わりに window.postMessage を捕まえる（guest_bridge.llm.test.ts と同じ型）。
 */

const PROTOCOL = 'itera:ipc:v2';

function loadBridge() {
  (window as any).__ITERA_PID__ = 'p1';
  delete (window as any).MetaOS;
  const posted: any[] = [];
  window.postMessage = ((msg: any) => posted.push(msg)) as any;
  new Function(bridgeSource)();
  const deliver = (data: any) => window.dispatchEvent(new MessageEvent('message', { data, source: window }));
  const requests = (action: string) => posted.filter((m) => m.type === 'req' && m.action === action);
  const respond = (req: any, payload: any, error: string | null = null) =>
    deliver({
      protocol: PROTOCOL,
      type: 'res',
      id: req.id,
      source: 'host',
      target: req.source,
      action: req.action,
      payload,
      error,
    });
  return { requests, respond };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const root = document.documentElement;

beforeEach(() => {
  root.removeAttribute('lang');
  root.removeAttribute('data-itera-lang');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('guest_bridge.js: <html lang> の追随', () => {
  it('appearance.locale を lang に入れ、入れたことを data-itera-lang で覚える', async () => {
    const b = loadBridge();
    const [req] = b.requests('sys:get_config');
    expect(req.payload).toEqual({ category: 'appearance' });
    b.respond(req, { locale: 'ja' });
    await flush();
    expect(root.getAttribute('lang')).toBe('ja');
    expect(root.hasAttribute('data-itera-lang')).toBe(true);
  });

  it('sys:get_config が失敗しても、既定の言語（en）で続ける', async () => {
    const b = loadBridge();
    const [req] = b.requests('sys:get_config');
    b.respond(req, null, 'host refused');
    await flush();
    expect(root.getAttribute('lang')).toBe('en');
    expect(root.hasAttribute('data-itera-lang')).toBe(true);
  });

  it('アプリが自分で lang を書いていれば、口に訊きもしない', async () => {
    root.setAttribute('lang', 'fr');
    const b = loadBridge();
    await flush();
    expect(b.requests('sys:get_config')).toHaveLength(0);
    expect(root.getAttribute('lang')).toBe('fr');
  });
});

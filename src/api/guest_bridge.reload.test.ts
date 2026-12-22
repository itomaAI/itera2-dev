// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import bridgeSource from './guest_bridge.js?raw';

/**
 * src/api/guest_bridge.reload.test.ts
 * MetaOS.host.reload（T-1440）のゲスト側: opts をそのまま host:reload に載せ、返事を返す。
 * jsdom では parent === window なので、ホストの代わりに window.postMessage を捕まえる（guest_bridge.test.ts と同じ型）。
 */

const PROTOCOL = 'itera:ipc:v2';

function loadBridge() {
  (window as any).__ITERA_PID__ = 'p1';
  delete (window as any).MetaOS;
  const posted: any[] = [];
  window.postMessage = ((msg: any) => posted.push(msg)) as any;
  new Function(bridgeSource)();
  const requests = () => posted.filter((m) => m.type === 'req' && m.action === 'host:reload');
  const respond = (req: any, payload: any, error: string | null = null) =>
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          protocol: PROTOCOL,
          type: 'res',
          id: req.id,
          source: 'host',
          target: req.source,
          action: req.action,
          payload,
          error,
        },
        source: window,
      }),
    );
  return { host: (window as any).MetaOS.host, requests, respond };
}

describe('guest_bridge.js: MetaOS.host.reload', () => {
  it('opts を host:reload に載せ、返事を返す', async () => {
    const b = loadBridge();
    const p = b.host.reload({ wake: true, note: 'apply 2.27.0' });
    const [req] = b.requests();
    expect(req.source).toBe('p1');
    expect(req.payload).toEqual({ opts: { wake: true, note: 'apply 2.27.0' } });
    b.respond(req, { ok: true, pending: true });
    expect(await p).toEqual({ ok: true, pending: true });
  });

  it('opts を省けば空', () => {
    const b = loadBridge();
    void b.host.reload();
    expect(b.requests()[0].payload).toEqual({ opts: {} });
  });

  it('断られたら失敗する', async () => {
    const b = loadBridge();
    const p = b.host.reload({});
    b.respond(b.requests()[0], null, 'refused');
    await expect(p).rejects.toThrow('refused');
  });
});

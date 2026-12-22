// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { HostApiRouter } from './HostApiRouter';

/**
 * src/api/HostApiRouter.reload.test.ts
 * host:reload（MetaOS.host.reload。T-1440）の配線: 呼んだプロセスの pid と、それが仕えるエンジンを渡し、返事と断りをそのまま返す。
 * 判定は core/sys/HostReload.ts（HostReload.test.ts）。
 */

function world(hostReload?: { request: (caller: any, opts: unknown) => any }) {
  const handlers = new Map<string, (payload: any, sourcePid: string) => Promise<any>>();
  const transport = { registerHandler: (action: string, handler: any) => handlers.set(action, handler) };
  const processes = new Map<string, any>([
    ['viewer', { pid: 'viewer', engine: 'root' }],
    ['sub_app', { pid: 'sub_app', engine: 'e1' }],
  ]);
  new HostApiRouter(transport as any, {
    vfs: {} as any,
    configManager: {} as any,
    processManager: { processes, on: vi.fn() } as any,
    engineFor: () => null,
    engines: null,
    guestLocalStore: {} as any,
    hostReload,
  });
  return (payload: any, pid: string) => handlers.get('host:reload')!(payload, pid);
}

describe('host:reload', () => {
  it('呼んだプロセスと、それが仕えるエンジンを渡す。居ないプロセスのエンジンは null', async () => {
    const request = vi.fn((_caller: any, _opts: unknown) => ({ ok: true, pending: true }));
    const call = world({ request });
    expect(await call({ opts: { wake: true } }, 'viewer')).toEqual({ ok: true, pending: true });
    await call({ opts: {} }, 'sub_app');
    await call({ opts: {} }, 'ghost');
    expect(request.mock.calls).toEqual([
      [{ pid: 'viewer', engine: 'root' }, { wake: true }],
      [{ pid: 'sub_app', engine: 'e1' }, {}],
      [{ pid: 'ghost', engine: null }, {}],
    ]);
  });

  it('断りは、呼び手への失敗になる', async () => {
    const call = world({
      request: () => {
        throw new Error('no');
      },
    });
    await expect(call({ opts: {} }, 'viewer')).rejects.toThrow('no');
  });

  it('組まれていなければ断る', async () => {
    await expect(world()({ opts: {} }, 'viewer')).rejects.toThrow('Reload is not available.');
  });
});

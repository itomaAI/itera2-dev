// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { HostApiRouter } from './HostApiRouter';

/**
 * src/api/HostApiRouter.usage.test.ts
 * fs:get_usage（MetaOS.fs.getUsage）: 容量のバイト 3 つと、ノードの数と 2 段の上限（T-0354・T-0830）。
 * 素の数だけを配る（シェル向けの percent / isFull は配らない）。
 */
function world(usage: any) {
  const handlers = new Map<string, (payload: any, sourcePid: string) => Promise<any>>();
  const transport = {
    registerHandler: (action: string, handler: any) => handlers.set(action, handler),
    sendEvent: vi.fn(),
  };
  new HostApiRouter(transport as any, {
    vfs: { getUsage: () => usage } as any,
    configManager: {} as any,
    processManager: { processes: new Map(), on: vi.fn() } as any,
    engineFor: () => null,
    engines: null,
    guestLocalStore: {} as any,
  });
  return { call: (action: string, payload: any, pid: string) => handlers.get(action)!(payload, pid) };
}

describe('fs:get_usage', () => {
  it('used / max / reserved と nodes { used, warn, max } だけを配る', async () => {
    const w = world({
      used: 10,
      max: 100,
      reserved: 5,
      percent: 10,
      isFull: false,
      nodes: { used: 123_456, warn: 100_000, max: 200_000 },
    });
    expect(await w.call('fs:get_usage', {}, 'home')).toEqual({
      used: 10,
      max: 100,
      reserved: 5,
      nodes: { used: 123_456, warn: 100_000, max: 200_000 },
    });
  });
});

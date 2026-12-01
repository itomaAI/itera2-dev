// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { HostApiRouter } from './HostApiRouter';

/**
 * src/api/HostApiRouter.device.test.ts
 * カメラ・マイクの流れの口の配線（MetaOS.device.openStream / listDevices。T-0971）。
 * ルーターは「誰が呼んだか（sourcePid）」を添えて表（DeviceStreams）へ渡すだけで、自分では何も決めない。
 * プロセスが終わったら、その流れを終えさせる。
 */

function world(withStreams = true) {
  const handlers = new Map<string, (payload: any, sourcePid: string) => Promise<any>>();
  const transport = {
    registerHandler: (action: string, handler: any) => handlers.set(action, handler),
    sendEvent: vi.fn(),
  };
  const processEvents = new Map<string, Function[]>();
  const deviceStreams = {
    listDevices: vi.fn(async () => [{ kind: 'videoinput', label: 'Cam', deviceId: 'c', groupId: 'g' }]),
    open: vi.fn(async (_pid: string, payload: any) => ({
      id: payload.id,
      sdp: { type: 'offer', sdp: 'o' },
      tracks: [],
    })),
    answer: vi.fn(async () => {}),
    close: vi.fn(() => true),
    closeAll: vi.fn(() => 1),
    grabFrame: vi.fn(async () => new Blob(['x'], { type: 'image/jpeg' })),
  };
  new HostApiRouter(transport as any, {
    vfs: {} as any,
    configManager: {} as any,
    processManager: {
      processes: new Map(),
      on: (event: string, cb: Function) => processEvents.set(event, [...(processEvents.get(event) ?? []), cb]),
    } as any,
    engineFor: () => null,
    engines: null,
    guestLocalStore: {} as any,
    deviceStreams: withStreams ? (deviceStreams as any) : null,
  });
  return {
    deviceStreams,
    call: (action: string, payload: any, pid: string) => handlers.get(action)!(payload, pid),
    fire: (event: string, ...args: unknown[]) => (processEvents.get(event) ?? []).forEach((cb) => cb(...args)),
  };
}

describe('dev:stream_* / dev:devices', () => {
  it('呼んだプロセスの pid を添えて表へ渡す', async () => {
    const w = world();
    const offer = await w.call('dev:stream_open', { id: 's1', video: true }, 'app1');
    expect(offer).toEqual({ id: 's1', sdp: { type: 'offer', sdp: 'o' }, tracks: [] });
    expect(w.deviceStreams.open).toHaveBeenCalledWith('app1', { id: 's1', video: true });

    expect(await w.call('dev:stream_answer', { id: 's1', sdp: { type: 'answer', sdp: 'a' } }, 'app1')).toEqual({
      ok: true,
    });
    expect(w.deviceStreams.answer).toHaveBeenCalledWith('app1', 's1', { type: 'answer', sdp: 'a' });

    const blob = await w.call('dev:stream_grab', { id: 's1', options: { type: 'image/png' } }, 'app1');
    expect(blob).toBeInstanceOf(Blob);
    expect(w.deviceStreams.grabFrame).toHaveBeenCalledWith('app1', 's1', { type: 'image/png' });

    expect(await w.call('dev:stream_close', { id: 's1' }, 'app1')).toEqual({ closed: true });
    expect(w.deviceStreams.close).toHaveBeenCalledWith('app1', 's1');

    expect(await w.call('dev:devices', {}, 'app1')).toEqual([
      { kind: 'videoinput', label: 'Cam', deviceId: 'c', groupId: 'g' },
    ]);
  });

  it('プロセスが終わったら、その流れを終えさせる', () => {
    const w = world();
    w.fire('process_killed', 'app1', {});
    expect(w.deviceStreams.closeAll).toHaveBeenCalledWith('app1');
  });

  it('表を持たないホストでは、理由を付けて断る', async () => {
    const w = world(false);
    await expect(w.call('dev:stream_open', { id: 's1', video: true }, 'app1')).rejects.toThrow(
      /Device streams are not available/,
    );
    await expect(w.call('dev:devices', {}, 'app1')).rejects.toThrow(/Device streams are not available/);
    // 表が無くても、プロセスの終わりで落ちない
    expect(() => w.fire('process_killed', 'app1', {})).not.toThrow();
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import bridgeSource from './guest_bridge.js?raw';

/**
 * src/api/guest_bridge.device.test.ts
 * ゲストの側の MetaOS.device.openStream / listDevices（T-0971）。
 *   - ホストに機器を取らせ（dev:stream_open）、offer に answer を返し（dev:stream_answer）、繋がってから取っ手を返す
 *   - 取っ手の close() は手元を畳んでホストに放させる（1 度だけ）。grabFrame() はホストに 1 枚を頼む
 *   - ホストの側で終わった知らせ（dev:stream_ended）で、手元を畳んで onended を呼ぶ
 * RTCPeerConnection・MediaStream は偽物（jsdom に無い）。ホストの代わりは guest_bridge.test.ts と同じ型。
 */

const PROTOCOL = 'itera:ipc:v2';

class FakeTrack {
  stopped = false;
  kind: string;
  constructor(kind: string) {
    this.kind = kind;
  }
  stop() {
    this.stopped = true;
  }
}
class FakeMediaStream {
  private tracks: FakeTrack[] = [];
  addTrack(t: FakeTrack) {
    this.tracks.push(t);
  }
  getTracks() {
    return this.tracks;
  }
}
class FakePC {
  static made: FakePC[] = [];
  connectionState = 'new';
  iceGatheringState = 'new';
  localDescription: any = null;
  remote: any = null;
  closed = false;
  private listeners = new Map<string, Array<(ev?: any) => void>>();
  config: any;
  constructor(config: any) {
    this.config = config;
    FakePC.made.push(this);
  }
  addEventListener(type: string, listener: (ev?: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, ev?: any) {
    (this.listeners.get(type) ?? []).forEach((l) => l(ev));
  }
  async setRemoteDescription(d: any) {
    this.remote = d;
    // 受けるトラックは offer で決まる
    this.emit('track', { track: new FakeTrack('video') });
    this.emit('track', { track: new FakeTrack('audio') });
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0 answer' };
  }
  async setLocalDescription(d: any) {
    this.localDescription = d;
    this.iceGatheringState = 'complete';
    this.emit('icegatheringstatechange');
  }
  become(state: string) {
    this.connectionState = state;
    this.emit('connectionstatechange');
  }
  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

function loadBridge(withPeer = true) {
  (window as any).__ITERA_PID__ = 'p1';
  delete (window as any).MetaOS;
  FakePC.made = [];
  if (withPeer) (globalThis as any).RTCPeerConnection = FakePC;
  else delete (globalThis as any).RTCPeerConnection;
  (globalThis as any).MediaStream = FakeMediaStream;
  const posted: any[] = [];
  window.postMessage = ((msg: any) => posted.push(msg)) as any;
  new Function(bridgeSource)();
  const requests = (action: string) => posted.filter((m) => m.type === 'req' && m.action === action);
  const deliver = (data: any) => window.dispatchEvent(new MessageEvent('message', { data, source: window }));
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
  // ホストからの知らせの形は、橋が出した要求の形を写して作る（type と宛先だけ替える）
  const notify = (action: string, payload: any) => {
    const sample = posted.find((m) => m.type === 'req');
    deliver({ ...sample, type: 'event', id: `evt_${Math.random()}`, source: 'host', target: 'p1', action, payload });
  };
  const device = (window as any).MetaOS.device;
  const OFFER = {
    sdp: { type: 'offer', sdp: 'v=0 offer' },
    tracks: [
      { kind: 'video', label: 'Cam', settings: { width: 640 } },
      { kind: 'audio', label: 'Mic', settings: {} },
    ],
  };
  /** 開いて、answer を返すところまで進める（まだ繋がっていない） */
  const openUntilAnswered = async (constraints: any = { video: true, audio: true }) => {
    const opening = device.openStream(constraints);
    opening.catch(() => {});
    await tick();
    const open = requests('dev:stream_open').at(-1);
    respond(open, { id: open.payload.id, ...OFFER });
    await tick();
    const answer = requests('dev:stream_answer').at(-1);
    respond(answer, { ok: true });
    await tick();
    return { opening, id: open.payload.id as string, open, answer, pc: FakePC.made.at(-1)! };
  };
  const openLive = async (constraints?: any) => {
    const o = await openUntilAnswered(constraints);
    o.pc.become('connected');
    return { ...o, handle: await o.opening };
  };
  return { device, requests, respond, notify, openUntilAnswered, openLive };
}

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

describe('MetaOS.device.openStream', () => {
  it('ホストに機器を取らせ、offer に answer を返し、繋がってから取っ手を返す', async () => {
    const b = loadBridge();
    const o = await b.openUntilAnswered({ video: { width: 1280 }, audio: true });
    expect(o.open.payload).toEqual({ id: o.id, video: { width: 1280 }, audio: true });
    expect(o.pc.config).toEqual({ iceServers: [] });
    expect(o.pc.remote).toEqual({ type: 'offer', sdp: 'v=0 offer' });
    expect(o.answer.payload).toEqual({ id: o.id, sdp: { type: 'answer', sdp: 'v=0 answer' } });

    // 繋がるまでは返さない
    let settled = false;
    void o.opening.then(() => (settled = true));
    await tick();
    expect(settled).toBe(false);
    o.pc.become('connecting');
    await tick();
    expect(settled).toBe(false);
    o.pc.become('connected');
    const handle = await o.opening;
    expect(handle.id).toBe(o.id);
    expect(handle.closed).toBe(false);
    expect(handle.stream.getTracks().map((t: FakeTrack) => t.kind)).toEqual(['video', 'audio']);
    expect(handle.tracks.map((t: any) => t.label)).toEqual(['Cam', 'Mic']);
  });

  it('close() は手元を畳み、ホストに放させる（1 度だけ）', async () => {
    const b = loadBridge();
    const { handle, pc, id } = await b.openLive();
    const tracks = handle.stream.getTracks();
    const closing = handle.close();
    await tick();
    expect(pc.closed).toBe(true);
    expect(tracks.every((t: FakeTrack) => t.stopped)).toBe(true);
    expect(handle.closed).toBe(true);
    const reqs = b.requests('dev:stream_close');
    expect(reqs.map((r) => r.payload)).toEqual([{ id }]);
    b.respond(reqs[0], { closed: true });
    expect(await closing).toBe(true);
    expect(await handle.close()).toBe(false);
    expect(b.requests('dev:stream_close')).toHaveLength(1);
  });

  it('grabFrame() はホストに 1 枚を頼む。閉じたあとは頼まない', async () => {
    const b = loadBridge();
    const { handle, id } = await b.openLive();
    const grabbing = handle.grabFrame({ type: 'image/png' });
    await tick();
    const req = b.requests('dev:stream_grab')[0];
    expect(req.payload).toEqual({ id, options: { type: 'image/png' } });
    const blob = new Blob(['x'], { type: 'image/png' });
    b.respond(req, blob);
    expect(await grabbing).toBe(blob);

    void handle.close();
    await tick();
    await expect(handle.grabFrame()).rejects.toThrow(/this stream is closed/);
    expect(b.requests('dev:stream_grab')).toHaveLength(1);
  });

  it('ホストの側で終わったら、手元を畳んで onended を呼ぶ（ホストへ閉じる要求は送らない）', async () => {
    const b = loadBridge();
    const { handle, pc, id } = await b.openLive();
    const reasons: string[] = [];
    handle.onended = (reason: string) => reasons.push(reason);
    b.notify('dev:stream_ended', { id, reason: 'Stopped by the user.' });
    expect(reasons).toEqual(['Stopped by the user.']);
    expect(handle.closed).toBe(true);
    expect(pc.closed).toBe(true);
    // 同じ知らせがもう 1 度来ても 1 度だけ
    b.notify('dev:stream_ended', { id, reason: 'Stopped by the user.' });
    expect(reasons).toHaveLength(1);
    expect(await handle.close()).toBe(false);
    expect(b.requests('dev:stream_close')).toEqual([]);
  });

  it('ほかの流れの知らせでは畳まない', async () => {
    const b = loadBridge();
    const { handle } = await b.openLive();
    b.notify('dev:stream_ended', { id: 'someone-else', reason: 'x' });
    expect(handle.closed).toBe(false);
  });

  it('ホストが機器を取れなかったら、その理由で失敗する（接続は作らない）', async () => {
    const b = loadBridge();
    const opening = b.device.openStream({ video: true });
    await tick();
    b.respond(b.requests('dev:stream_open')[0], null, 'MetaOS.device.openStream: NotAllowedError: Permission denied');
    await expect(opening).rejects.toThrow(/NotAllowedError: Permission denied/);
    expect(FakePC.made).toEqual([]);
    expect(b.requests('dev:stream_close')).toEqual([]);
  });

  it('繋がらなかったら、手元を畳み、ホストにも放させて失敗する', async () => {
    const b = loadBridge();
    const o = await b.openUntilAnswered();
    o.pc.become('failed');
    await expect(o.opening).rejects.toThrow(/the connection to the host failed/);
    expect(o.pc.closed).toBe(true);
    expect(b.requests('dev:stream_close').map((r) => r.payload)).toEqual([{ id: o.id }]);
  });

  it('繋がるのを待っている間にホストの側で終わったら、その理由で失敗する', async () => {
    const b = loadBridge();
    const o = await b.openUntilAnswered();
    b.notify('dev:stream_ended', { id: o.id, reason: 'The camera stopped.' });
    await expect(o.opening).rejects.toThrow('MetaOS.device.openStream: The camera stopped.');
    expect(o.pc.closed).toBe(true);
    expect(b.requests('dev:stream_close')).toEqual([]);
  });

  it('RTCPeerConnection の無いブラウザでは、ホストに頼む前に断る', async () => {
    const b = loadBridge(false);
    await expect(b.device.openStream({ video: true })).rejects.toThrow(/RTCPeerConnection is not available/);
    expect(b.requests('dev:stream_open')).toEqual([]);
  });

  it('どの経路でも、拾われない失敗（unhandled rejection）を残さない', async () => {
    const b = loadBridge();
    const live = await b.openLive();
    void live.handle.close();
    const failed = await b.openUntilAnswered();
    failed.pc.become('failed');
    await failed.opening.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(unhandled).toEqual([]);
  });
});

describe('MetaOS.device.listDevices', () => {
  it('ホストに訊く', async () => {
    const b = loadBridge();
    const listing = b.device.listDevices();
    await tick();
    const req = b.requests('dev:devices')[0];
    expect(req.payload).toEqual({});
    b.respond(req, [{ kind: 'videoinput', label: 'Cam', deviceId: 'c', groupId: 'g' }]);
    expect(await listing).toEqual([{ kind: 'videoinput', label: 'Cam', deviceId: 'c', groupId: 'g' }]);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANSWER_DEADLINE_MS,
  DeviceStreams,
  MAX_STREAMS_PER_PROCESS,
  VIDEO_MAX_BITRATE,
  parseFrameOptions,
  parseStreamRequest,
} from './DeviceStreams';

/**
 * src/api/DeviceStreams.test.ts
 * ゲストへ渡すカメラ・マイクの流れの表（MetaOS.device.openStream。T-0971）。
 * 機器・接続は偽物を差す。見るのは: 機器をいつ取り、いつ必ず放すか／誰の流れか（pid）／ホストの側で終えたときだけ知らせること。
 * 本物のブラウザでの繋がり（RTCPeerConnection）は実ブラウザの台で確かめる。
 */

class FakeTrack {
  stopped = false;
  kind: string;
  label: string;
  private listeners: Array<() => void> = [];
  constructor(kind: string, label = `fake ${kind}`) {
    this.kind = kind;
    this.label = label;
  }
  stop() {
    this.stopped = true;
  }
  getSettings() {
    return this.kind === 'video' ? { width: 640, height: 480 } : {};
  }
  addEventListener(_type: 'ended', listener: () => void) {
    this.listeners.push(listener);
  }
  fireEnded() {
    this.listeners.forEach((l) => l());
  }
}

class FakeStream {
  tracks: FakeTrack[];
  constructor(tracks: FakeTrack[]) {
    this.tracks = tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

class FakePeer {
  closed = false;
  added: FakeTrack[] = [];
  localDescription: { type: string; sdp: string } | null = null;
  remote: unknown = null;
  iceGatheringState = 'new';
  connectionState = 'new';
  failRemote = false;
  refuseParameters = false;
  senders: Array<{ kind: string; set: any[] }> = [];
  private listeners = new Map<string, Array<() => void>>();
  addTrack(track: FakeTrack) {
    this.added.push(track);
    const record = { kind: track.kind, set: [] as any[] };
    this.senders.push(record);
    return {
      getParameters: () => ({ encodings: [{ active: true }] }),
      setParameters: async (parameters: any) => {
        if (this.refuseParameters) throw new Error('InvalidModificationError');
        record.set.push(parameters);
      },
    };
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0 offer' };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
    this.iceGatheringState = 'complete';
    this.emit('icegatheringstatechange');
  }
  async setRemoteDescription(d: unknown) {
    if (this.failRemote) throw new Error('bad sdp');
    this.remote = d;
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string) {
    (this.listeners.get(type) ?? []).forEach((l) => l());
  }
  close() {
    this.closed = true;
  }
}

function world(opts: { noMedia?: boolean; gum?: (c: any) => Promise<FakeStream> } = {}) {
  const sent: Array<{ pid: string; action: string; payload: any }> = [];
  const peers: FakePeer[] = [];
  const streams: FakeStream[] = [];
  const asked: any[] = [];
  const released: unknown[] = [];
  const grabbed: any[] = [];
  let changes = 0;
  const media = {
    getUserMedia: async (c: any) => {
      asked.push(c);
      if (opts.gum) return opts.gum(c);
      const s = new FakeStream([
        ...(c.video ? [new FakeTrack('video')] : []),
        ...(c.audio ? [new FakeTrack('audio')] : []),
      ]);
      streams.push(s);
      return s;
    },
    enumerateDevices: async () => [
      { kind: 'videoinput', label: 'Desk cam', deviceId: 'c1', groupId: 'g1', toJSON: () => ({}) },
      { kind: 'audioinput', label: '', deviceId: 'm1', groupId: 'g2', toJSON: () => ({}) },
    ],
  };
  const ds = new DeviceStreams({
    media: () => (opts.noMedia ? null : media),
    createPeer: () => {
      const p = new FakePeer();
      peers.push(p);
      return p;
    },
    send: (pid, action, payload) => sent.push({ pid, action, payload }),
    grab: async (stream, options) => {
      grabbed.push({ stream, options });
      return new Blob(['frame'], { type: options.type });
    },
    release: (stream) => released.push(stream),
    onChange: () => {
      changes += 1;
    },
  });
  return { ds, sent, peers, streams, asked, released, grabbed, changes: () => changes };
}

const ANSWER = { type: 'answer', sdp: 'v=0 answer' };

afterEach(() => {
  vi.useRealTimers();
});

describe('開く要求の形', () => {
  it('video・audio は true か制約のオブジェクト。どちらか 1 つは要る', () => {
    expect(parseStreamRequest({ id: 'a', video: true })).toEqual({
      ok: true,
      request: { id: 'a', video: true, audio: false },
    });
    expect(parseStreamRequest({ id: 'a', video: { width: 1280 }, audio: true })).toEqual({
      ok: true,
      request: { id: 'a', video: { width: 1280 }, audio: true },
    });
    expect(parseStreamRequest({ id: 'a' }).ok).toBe(false);
    expect(parseStreamRequest({ id: 'a', video: false, audio: null }).ok).toBe(false);
    expect(parseStreamRequest({ id: 'a', video: 'yes' }).ok).toBe(false);
    expect(parseStreamRequest({ id: 'a', audio: [1] }).ok).toBe(false);
    expect(parseStreamRequest({ id: '', video: true }).ok).toBe(false);
    expect(parseStreamRequest({ video: true }).ok).toBe(false);
    expect(parseStreamRequest(null).ok).toBe(false);
  });

  it('1 枚の型と品質。知らない型・範囲の外は断る（黙って既定に替えない）', () => {
    expect(parseFrameOptions(undefined)).toEqual({ ok: true, options: { type: 'image/jpeg', quality: 0.92 } });
    expect(parseFrameOptions({ type: 'image/png', quality: 1 })).toEqual({
      ok: true,
      options: { type: 'image/png', quality: 1 },
    });
    expect(parseFrameOptions({ type: 'image/gif' }).ok).toBe(false);
    expect(parseFrameOptions({ quality: 2 }).ok).toBe(false);
    expect(parseFrameOptions({ quality: '0.5' }).ok).toBe(false);
    expect(parseFrameOptions('png').ok).toBe(false);
  });
});

describe('DeviceStreams — 開く', () => {
  it('ホストが機器を取り、トラックを接続に載せて offer を返す', async () => {
    const w = world();
    const res = await w.ds.open('app1', { id: 's1', video: { width: 1280 }, audio: true });
    expect(w.asked).toEqual([{ video: { width: 1280 }, audio: true }]);
    expect(res.id).toBe('s1');
    expect(res.sdp).toEqual({ type: 'offer', sdp: 'v=0 offer' });
    expect(res.tracks).toEqual([
      { kind: 'video', label: 'fake video', settings: { width: 640, height: 480 } },
      { kind: 'audio', label: 'fake audio', settings: {} },
    ]);
    expect(w.peers[0].added).toEqual(w.streams[0].tracks);
    expect(w.ds.list()).toEqual([{ pid: 'app1', id: 's1', video: true, audio: true, since: expect.any(Number) }]);
    expect(w.changes()).toBe(1);
    expect(w.sent).toEqual([]);
  });

  it('受けられない要求・機器の無いブラウザでは、機器に触らずに断る', async () => {
    const w = world();
    await expect(w.ds.open('app1', { id: 's1' })).rejects.toThrow(/ask for video, audio or both/);
    expect(w.asked).toEqual([]);
    const none = world({ noMedia: true });
    await expect(none.ds.open('app1', { id: 's1', video: true })).rejects.toThrow(/not available in this browser/);
    expect(none.ds.count()).toBe(0);
  });

  it('機器が取れなかった（利用者が断った）ら、理由を付けて失敗し、表に残さない', async () => {
    const w = world({
      gum: async () => {
        throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
      },
    });
    await expect(w.ds.open('app1', { id: 's1', video: true })).rejects.toThrow(
      'MetaOS.device.openStream: NotAllowedError: Permission denied',
    );
    expect(w.ds.count()).toBe(0);
    expect(w.ds.list()).toEqual([]);
    expect(w.changes()).toBe(0);
    expect(w.peers).toEqual([]);
  });

  it('同じ id は 2 つ開けない。1 つのプロセスが開ける数には上限がある（ほかのプロセスは数えない）', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    await expect(w.ds.open('app1', { id: 's1', video: true })).rejects.toThrow(/already open/);
    for (let i = 2; i <= MAX_STREAMS_PER_PROCESS; i++) await w.ds.open('app1', { id: `s${i}`, audio: true });
    await expect(w.ds.open('app1', { id: 'more', audio: true })).rejects.toThrow(/too many open streams/);
    await expect(w.ds.open('app2', { id: 's1', audio: true })).resolves.toBeTruthy();
    expect(w.ds.count()).toBe(MAX_STREAMS_PER_PROCESS + 1);
  });

  it('許可を待っている間にプロセスが終わったら、あとで取れた機器をすぐ放す', async () => {
    let give!: (s: FakeStream) => void;
    const late = new FakeStream([new FakeTrack('video')]);
    const w = world({ gum: () => new Promise<FakeStream>((ok) => (give = ok)) });
    const opening = w.ds.open('app1', { id: 's1', video: true });
    await Promise.resolve();
    // 機器をまだ使っていない流れは、表には在るが、画面には出さない
    expect(w.ds.count()).toBe(1);
    expect(w.ds.list()).toEqual([]);
    expect(w.ds.closeAll('app1')).toBe(1);
    give(late);
    await expect(opening).rejects.toThrow(/closed before it opened/);
    expect(late.tracks[0].stopped).toBe(true);
    expect(w.ds.count()).toBe(0);
    expect(w.ds.list()).toEqual([]);
    expect(w.peers).toEqual([]);
  });
});

describe('DeviceStreams — 繋ぐ', () => {
  it('answer を受けて繋ぐ。同じ流れに 2 度目は受けない', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    await w.ds.answer('app1', 's1', ANSWER);
    expect(w.peers[0].remote).toEqual(ANSWER);
    await expect(w.ds.answer('app1', 's1', ANSWER)).rejects.toThrow(/not waiting for an answer/);
  });

  it('繋いだあと、映像の送り手にだけ「解像度を落とさない」設定を置く', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true, audio: true });
    expect(w.peers[0].senders.map((s) => s.set.length)).toEqual([0, 0]);
    await w.ds.answer('app1', 's1', ANSWER);
    const [video, audio] = w.peers[0].senders;
    expect(video.kind).toBe('video');
    expect(video.set).toEqual([
      {
        encodings: [{ active: true, maxBitrate: VIDEO_MAX_BITRATE, scaleResolutionDownBy: 1 }],
        degradationPreference: 'maintain-resolution',
      },
    ]);
    expect(audio.set).toEqual([]);
  });

  it('その設定をブラウザが断っても、流れは使える（失敗にしない）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    w.peers[0].refuseParameters = true;
    await expect(w.ds.answer('app1', 's1', ANSWER)).resolves.toBeUndefined();
    expect(w.ds.count()).toBe(1);
    expect(w.streams[0].tracks[0].stopped).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('ほかのプロセスの流れには答えられない。形の違う answer は断る', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    await expect(w.ds.answer('app2', 's1', ANSWER)).rejects.toThrow(/no such stream/);
    await expect(w.ds.answer('app1', 's1', { type: 'offer', sdp: 'x' })).rejects.toThrow(/invalid answer/);
    await expect(w.ds.answer('app1', 's1', null)).rejects.toThrow(/invalid answer/);
    expect(w.peers[0].remote).toBeNull();
    // 断っただけで、流れは answer を待ったまま
    await w.ds.answer('app1', 's1', ANSWER);
    expect(w.peers[0].remote).toEqual(ANSWER);
  });

  it('answer を当てられなかったら、流れを終えて機器を放す', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    w.peers[0].failRemote = true;
    await expect(w.ds.answer('app1', 's1', ANSWER)).rejects.toThrow(/bad sdp/);
    expect(w.streams[0].tracks[0].stopped).toBe(true);
    expect(w.peers[0].closed).toBe(true);
    expect(w.ds.count()).toBe(0);
  });

  it('answer が来ないまま時間が過ぎたら、機器を放して知らせる', async () => {
    vi.useFakeTimers();
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    vi.advanceTimersByTime(ANSWER_DEADLINE_MS - 1);
    expect(w.ds.count()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(w.ds.count()).toBe(0);
    expect(w.streams[0].tracks[0].stopped).toBe(true);
    expect(w.sent).toEqual([
      { pid: 'app1', action: 'dev:stream_ended', payload: { id: 's1', reason: 'The app did not answer.' } },
    ]);
  });

  it('answer が来たあとは、その時間切れは効かない', async () => {
    vi.useFakeTimers();
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    await w.ds.answer('app1', 's1', ANSWER);
    vi.advanceTimersByTime(ANSWER_DEADLINE_MS * 2);
    expect(w.ds.count()).toBe(1);
    expect(w.sent).toEqual([]);
  });
});

describe('DeviceStreams — 終える', () => {
  it('ゲストが閉じる: トラックを止め、接続を閉じ、1 枚取りの持ち物を手放す。知らせは出さない', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true, audio: true });
    await w.ds.answer('app1', 's1', ANSWER);
    expect(w.ds.close('app1', 's1')).toBe(true);
    expect(w.streams[0].tracks.map((t) => t.stopped)).toEqual([true, true]);
    expect(w.peers[0].closed).toBe(true);
    expect(w.released).toEqual([w.streams[0]]);
    expect(w.sent).toEqual([]);
    expect(w.ds.list()).toEqual([]);
    expect(w.changes()).toBe(2);
    // 2 度目は何もしない
    expect(w.ds.close('app1', 's1')).toBe(false);
    expect(w.changes()).toBe(2);
  });

  it('ほかのプロセスの流れは閉じられない', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    expect(w.ds.close('app2', 's1')).toBe(false);
    expect(w.ds.close('app1', 123)).toBe(false);
    expect(w.streams[0].tracks[0].stopped).toBe(false);
    expect(w.ds.count()).toBe(1);
  });

  it('プロセスが終わったら、その流れだけを全部終える', async () => {
    const w = world();
    await w.ds.open('app1', { id: 'a', video: true });
    await w.ds.open('app1', { id: 'b', audio: true });
    await w.ds.open('app2', { id: 'a', audio: true });
    expect(w.ds.closeAll('app1')).toBe(2);
    expect(w.streams.map((s) => s.tracks[0].stopped)).toEqual([true, true, false]);
    expect(w.ds.list().map((r) => `${r.pid}/${r.id}`)).toEqual(['app2/a']);
    expect(w.sent).toEqual([]);
    expect(w.ds.closeAll('app1')).toBe(0);
  });

  it('利用者がホストの画面から止めたら、開いたプロセスに知らせる', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    expect(w.ds.stop('app1', 's1')).toBe(true);
    expect(w.streams[0].tracks[0].stopped).toBe(true);
    expect(w.sent).toEqual([
      { pid: 'app1', action: 'dev:stream_ended', payload: { id: 's1', reason: 'Stopped by the user.' } },
    ]);
    expect(w.ds.stop('app1', 's1')).toBe(false);
    expect(w.sent).toHaveLength(1);
  });

  it('機器が止まったら、流れを丸ごと終えて 1 度だけ知らせる', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true, audio: true });
    const [video, audio] = w.streams[0].tracks;
    video.fireEnded();
    audio.fireEnded();
    expect(audio.stopped).toBe(true);
    expect(w.peers[0].closed).toBe(true);
    expect(w.sent).toEqual([
      { pid: 'app1', action: 'dev:stream_ended', payload: { id: 's1', reason: 'The camera stopped.' } },
    ]);
    expect(w.ds.count()).toBe(0);
  });

  it('ゲストとの接続が切れたら、機器を放して知らせる', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', audio: true });
    await w.ds.answer('app1', 's1', ANSWER);
    w.peers[0].connectionState = 'connected';
    w.peers[0].emit('connectionstatechange');
    expect(w.ds.count()).toBe(1);
    w.peers[0].connectionState = 'failed';
    w.peers[0].emit('connectionstatechange');
    expect(w.streams[0].tracks[0].stopped).toBe(true);
    expect(w.sent).toEqual([
      {
        pid: 'app1',
        action: 'dev:stream_ended',
        payload: { id: 's1', reason: 'The connection to the app failed.' },
      },
    ]);
  });
});

describe('DeviceStreams — 1 枚と機器の一覧', () => {
  it('元の流れから 1 枚を取る（既定は JPEG・0.92）', async () => {
    const w = world();
    await w.ds.open('app1', { id: 's1', video: true });
    const blob = await w.ds.grabFrame('app1', 's1', undefined);
    expect(blob.type).toBe('image/jpeg');
    expect(w.grabbed).toEqual([{ stream: w.streams[0], options: { type: 'image/jpeg', quality: 0.92 } }]);
    await w.ds.grabFrame('app1', 's1', { type: 'image/png', quality: 0.5 });
    expect(w.grabbed[1].options).toEqual({ type: 'image/png', quality: 0.5 });
  });

  it('ほかのプロセスの流れ・映像の無い流れ・受けられない指定からは取らない', async () => {
    const w = world();
    await w.ds.open('app1', { id: 'v', video: true });
    await w.ds.open('app1', { id: 'a', audio: true });
    await expect(w.ds.grabFrame('app2', 'v', {})).rejects.toThrow(/no such stream/);
    await expect(w.ds.grabFrame('app1', 'a', {})).rejects.toThrow(/has no video/);
    await expect(w.ds.grabFrame('app1', 'v', { type: 'image/gif' })).rejects.toThrow(/"type" must be one of/);
    w.ds.close('app1', 'v');
    await expect(w.ds.grabFrame('app1', 'v', {})).rejects.toThrow(/no such stream/);
    expect(w.grabbed).toEqual([]);
  });

  it('機器の一覧は種類・名前・id だけを返す', async () => {
    const w = world();
    expect(await w.ds.listDevices()).toEqual([
      { kind: 'videoinput', label: 'Desk cam', deviceId: 'c1', groupId: 'g1' },
      { kind: 'audioinput', label: '', deviceId: 'm1', groupId: 'g2' },
    ]);
    await expect(world({ noMedia: true }).ds.listDevices()).rejects.toThrow(/not available in this browser/);
  });
});

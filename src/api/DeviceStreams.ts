/**
 * src/api/DeviceStreams.ts
 * Itera OS v2: MetaOS.device.openStream の実体 —— ゲストへ渡しているカメラ・マイクの流れの表（T-0971）
 *
 * なぜホストに在るか: ゲストの文書は opaque origin で、ブラウザは opaque origin の文書の getUserMedia を、
 * Permissions Policy で委ねても・利用者が許可していても断る（2026-12-01 に Chromium 151・Firefox 151 で実測。
 * ゲストの中に本物の URL の頁を入れても、sandbox が継がれて同じ）。MediaStreamTrack は postMessage で移せない。
 * ゲストに MediaStream として届けられる道は RTCPeerConnection だけである。
 *
 * 1 本の流れ:
 *   open     … ホストの文書で getUserMedia → RTCPeerConnection に載せて offer を作り、候補を集め終えてから返す
 *   answer   … ゲストの answer を受けて繋ぐ
 *   close    … ゲストが放す ／ closeAll … プロセスが終わった ／ stop … 利用者がホストの画面から止めた
 *   知らせ   … ホストの側で終わった（利用者が止めた・機器が止まった・繋がらなかった）ことを、開いたプロセスにだけ
 *              `dev:stream_ended` で伝える
 * STUN・TURN は使わない（候補はこの機械のものだけで、映像・音声は外へ出ない）。受け手には圧縮（VP8／H.264・Opus）を
 * 通ったものが届く。圧縮を通らない 1 枚は `grabFrame`（ホストが持っている元のトラックから取る）。
 *
 * 誰が開いてよいかを、ここは決めない（どのゲストも開ける）。代わりに、開いている流れを `list()` で見せ、ホストの画面が
 * 「どのプロセスが何を使っているか」を出して止められるようにする（2026-12-01 山内さんの決め: 表示と止める口だけ）。
 */

/** 1 つのプロセスが同時に開ける流れの数。閉じ忘れが機器と接続を抱え続けないための上限 */
export const MAX_STREAMS_PER_PROCESS = 4;
/** offer を返してから answer を待つ長さ。開始の RPC が時間切れになったゲストの流れを残さないため */
export const ANSWER_DEADLINE_MS = 30_000;
/** 候補集めの上限。集め終えた知らせが来ないブラウザ・環境でも、そこまでに集まった候補で進む */
export const ICE_GATHERING_BOUND_MS = 5_000;
/**
 * 映像の送り手に置く上限のビットレート。既定のままだと、同じ機械の中でも帯域の見積もりが低いところから始まり、
 * 解像度を落として送る（1280x720 のカメラで、Chromium 151 は 320x180 から 20 秒かけて 960x540、Firefox 151 は 15 秒ほど
 * 960x540。2026-12-01 実測）。上限を上げ・縮小を止め・解像度を保つ設定にすると、両方とも最初から 1280x720 で届いた。
 * 1280x720 より大きいカメラでは測っていない。
 */
export const VIDEO_MAX_BITRATE = 8_000_000;

const FRAME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type FrameType = (typeof FRAME_TYPES)[number];
export interface FrameOptions {
  type: FrameType;
  quality: number;
}

/** ここが使う分だけの面（本物は MediaStreamTrack / MediaStream / RTCPeerConnection / navigator.mediaDevices） */
export interface TrackLike {
  readonly kind: string;
  readonly label: string;
  stop(): void;
  getSettings?(): object;
  addEventListener(type: 'ended', listener: () => void): void;
}
export interface StreamLike {
  getTracks(): TrackLike[];
}
export interface SenderLike {
  getParameters(): any;
  setParameters(parameters: any): Promise<unknown>;
}
export interface PeerLike {
  addTrack(track: any, ...streams: any[]): SenderLike;
  createOffer(): Promise<any>;
  setLocalDescription(description: any): Promise<void>;
  setRemoteDescription(description: any): Promise<void>;
  readonly localDescription: { type: string; sdp: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState: string;
  addEventListener(type: string, listener: () => void): void;
  close(): void;
}
export interface MediaLike {
  getUserMedia(constraints: { video: any; audio: any }): Promise<StreamLike>;
  enumerateDevices(): Promise<Array<{ kind: string; label: string; deviceId: string; groupId: string }>>;
}

export interface DeviceStreamsDeps {
  /** `navigator.mediaDevices`。無いブラウザ・安全でない文脈では null */
  media(): MediaLike | null;
  createPeer(): PeerLike;
  /** 開いたプロセスへ知らせる。相手がもう居なければ何もしない */
  send(pid: string, action: 'dev:stream_ended', payload: { id: string; reason: string }): void;
  /** その流れの映像から、いまの 1 枚を画像にする */
  grab(stream: StreamLike, options: FrameOptions): Promise<Blob>;
  /** `grab` がその流れのために持ったものを手放す */
  release?(stream: StreamLike): void;
  /** 表が変わった（機器を使い始めた・放した） */
  onChange?(): void;
}

export interface StreamRequest {
  id: string;
  video: true | Record<string, unknown> | false;
  audio: true | Record<string, unknown> | false;
}

/** 画面に出す 1 行（機器を実際に使っている流れだけ） */
export interface OpenStreamRow {
  pid: string;
  id: string;
  video: boolean;
  audio: boolean;
  since: number;
}

export interface TrackInfo {
  kind: string;
  label: string;
  settings: Record<string, unknown>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseKind(value: unknown, name: string): true | Record<string, unknown> | false | string {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (isPlainObject(value)) return value;
  return `"${name}" must be true, false or a constraints object`;
}

/** 開く要求の形を確かめる。受けられなければ理由を返す */
export function parseStreamRequest(
  payload: unknown,
): { ok: true; request: StreamRequest } | { ok: false; reason: string } {
  if (!isPlainObject(payload)) return { ok: false, reason: 'the request must be an object' };
  const { id } = payload;
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) return { ok: false, reason: 'invalid stream id' };
  const video = parseKind(payload.video, 'video');
  if (typeof video === 'string') return { ok: false, reason: video };
  const audio = parseKind(payload.audio, 'audio');
  if (typeof audio === 'string') return { ok: false, reason: audio };
  if (video === false && audio === false) return { ok: false, reason: 'ask for video, audio or both' };
  return { ok: true, request: { id, video, audio } };
}

/** 1 枚を取る要求の形。知らない型・範囲の外の品質は断る（黙って既定に替えない） */
export function parseFrameOptions(
  options: unknown,
): { ok: true; options: FrameOptions } | { ok: false; reason: string } {
  const o = options === undefined || options === null ? {} : options;
  if (!isPlainObject(o)) return { ok: false, reason: 'options must be an object' };
  const type = o.type === undefined ? 'image/jpeg' : o.type;
  if (!FRAME_TYPES.includes(type as FrameType)) {
    return { ok: false, reason: `"type" must be one of ${FRAME_TYPES.join(', ')}` };
  }
  const quality = o.quality === undefined ? 0.92 : o.quality;
  if (typeof quality !== 'number' || !(quality >= 0 && quality <= 1)) {
    return { ok: false, reason: '"quality" must be a number between 0 and 1' };
  }
  return { ok: true, options: { type: type as FrameType, quality } };
}

function describeMediaError(err: unknown): string {
  const name = (err as { name?: unknown })?.name;
  const message = (err as { message?: unknown })?.message;
  const text = typeof message === 'string' && message ? message : String(err);
  return typeof name === 'string' && name && name !== 'Error' ? `${name}: ${text}` : text;
}

function describeTrack(track: TrackLike): TrackInfo {
  let settings: Record<string, unknown> = {};
  try {
    settings = { ...(track.getSettings?.() ?? {}) } as Record<string, unknown>;
  } catch {
    // 設定を答えないトラックは、設定なしとして伝える
  }
  return { kind: track.kind, label: track.label, settings };
}

/** 候補を集め終えるまで待つ（上限つき） */
function gathered(peer: PeerLike): Promise<void> {
  return new Promise((resolve) => {
    if (peer.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, ICE_GATHERING_BOUND_MS);
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    });
  });
}

type State = 'opening' | 'offered' | 'live';
interface Entry {
  pid: string;
  id: string;
  state: State;
  ended: boolean;
  stream: StreamLike | null;
  peer: PeerLike | null;
  videoSenders: SenderLike[];
  video: boolean;
  audio: boolean;
  since: number;
  deadline: ReturnType<typeof setTimeout> | null;
}

const WHO = 'MetaOS.device.openStream';

export class DeviceStreams {
  private readonly deps: DeviceStreamsDeps;
  private readonly table = new Map<string, Entry>();

  constructor(deps: DeviceStreamsDeps) {
    this.deps = deps;
  }

  private key(pid: string, id: string): string {
    return `${pid}\u0000${id}`;
  }

  private find(pid: string, id: unknown): Entry | null {
    if (typeof id !== 'string') return null;
    return this.table.get(this.key(pid, id)) ?? null;
  }

  private media(who: string): MediaLike {
    const media = this.deps.media();
    if (!media) throw new Error(`${who}: the camera and the microphone are not available in this browser.`);
    return media;
  }

  /**
   * 流れを終える（何度呼ばれても 1 度だけ効く）。機器を放し、接続を閉じ、表から外す。
   * `notify` はホストの側の都合で終えたとき（ゲストが自分で閉じたとき・プロセスが終わったときは知らせない）。
   */
  private end(entry: Entry, reason: string, notify: boolean): boolean {
    if (entry.ended) return false;
    entry.ended = true;
    if (entry.deadline) clearTimeout(entry.deadline);
    entry.deadline = null;
    this.table.delete(this.key(entry.pid, entry.id));
    const stream = entry.stream;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      this.deps.release?.(stream);
    }
    entry.peer?.close();
    if (notify) this.deps.send(entry.pid, 'dev:stream_ended', { id: entry.id, reason });
    if (stream) this.deps.onChange?.();
    return true;
  }

  /** 流れを開き、offer を返す。要求が受けられない・機器が取れないときは投げる（開始の RPC がそのまま失敗する） */
  async open(
    pid: string,
    payload: unknown,
  ): Promise<{ id: string; sdp: { type: string; sdp: string }; tracks: TrackInfo[] }> {
    const parsed = parseStreamRequest(payload);
    if (!parsed.ok) throw new Error(`${WHO}: ${parsed.reason}`);
    const { id, video, audio } = parsed.request;
    const media = this.media(WHO);
    const key = this.key(pid, id);
    if (this.table.has(key)) throw new Error(`${WHO}: a stream with this id is already open`);
    let mine = 0;
    for (const e of this.table.values()) if (e.pid === pid) mine += 1;
    if (mine >= MAX_STREAMS_PER_PROCESS) {
      throw new Error(`${WHO}: too many open streams (max ${MAX_STREAMS_PER_PROCESS}). Close one first.`);
    }

    // 先に表へ載せる（許可の窓で待っている間にプロセスが終わったら、取れた機器をすぐ放せるように）
    const entry: Entry = {
      pid,
      id,
      state: 'opening',
      ended: false,
      stream: null,
      peer: null,
      videoSenders: [],
      video: false,
      audio: false,
      since: Date.now(),
      deadline: null,
    };
    this.table.set(key, entry);
    const closedEarly = () => new Error(`${WHO}: the stream was closed before it opened.`);
    try {
      let stream: StreamLike;
      try {
        stream = await media.getUserMedia({ video, audio });
      } catch (err) {
        throw new Error(`${WHO}: ${describeMediaError(err)}`);
      }
      if (entry.ended) {
        for (const track of stream.getTracks()) track.stop();
        throw closedEarly();
      }
      const tracks = stream.getTracks();
      entry.stream = stream;
      entry.video = tracks.some((t) => t.kind === 'video');
      entry.audio = tracks.some((t) => t.kind === 'audio');
      this.deps.onChange?.();
      for (const track of tracks) {
        // 機器が抜かれた・ブラウザの側で止められた（こちらの stop() では来ない）
        track.addEventListener('ended', () => {
          this.end(entry, `The ${track.kind === 'video' ? 'camera' : 'microphone'} stopped.`, true);
        });
      }

      const peer = this.deps.createPeer();
      entry.peer = peer;
      for (const track of tracks) {
        const sender = peer.addTrack(track, stream);
        if (track.kind === 'video') entry.videoSenders.push(sender);
      }
      peer.addEventListener('connectionstatechange', () => {
        if (peer.connectionState === 'failed') this.end(entry, 'The connection to the app failed.', true);
      });
      await peer.setLocalDescription(await peer.createOffer());
      await gathered(peer);
      if (entry.ended) throw closedEarly();
      const local = peer.localDescription;
      if (!local) throw new Error(`${WHO}: the browser produced no offer.`);

      entry.state = 'offered';
      entry.deadline = setTimeout(() => this.end(entry, 'The app did not answer.', true), ANSWER_DEADLINE_MS);
      return { id, sdp: { type: local.type, sdp: local.sdp }, tracks: tracks.map(describeTrack) };
    } catch (err) {
      this.end(entry, '', false);
      throw err;
    }
  }

  /** ゲストの answer を受けて繋ぐ。その pid の、offer を返したばかりの流れだけ */
  async answer(pid: string, id: unknown, sdp: unknown): Promise<void> {
    const entry = this.find(pid, id);
    if (!entry || !entry.peer) throw new Error(`${WHO}: no such stream`);
    if (entry.state !== 'offered') throw new Error(`${WHO}: this stream is not waiting for an answer`);
    const s = sdp as { type?: unknown; sdp?: unknown } | null;
    if (!s || s.type !== 'answer' || typeof s.sdp !== 'string') throw new Error(`${WHO}: invalid answer`);
    // 先に状態を進める（同じ answer が 2 度届いても、2 度目は上で断る）
    entry.state = 'live';
    if (entry.deadline) clearTimeout(entry.deadline);
    entry.deadline = null;
    try {
      await entry.peer.setRemoteDescription({ type: 'answer', sdp: s.sdp });
    } catch (err) {
      this.end(entry, '', false);
      throw new Error(`${WHO}: ${describeMediaError(err)}`);
    }
    await this.keepResolution(entry);
  }

  /**
   * 映像を、解像度を落とさずに送らせる（理由と測った値は VIDEO_MAX_BITRATE の註）。繋ぐ段が済んでから置く。
   * ブラウザに断られても流れそのものは使える（解像度が低いところから始まるだけ）ので、失敗にはせず、ホストの記録に残す。
   */
  private async keepResolution(entry: Entry): Promise<void> {
    for (const sender of entry.videoSenders) {
      if (entry.ended) return;
      try {
        const parameters = sender.getParameters();
        if (!Array.isArray(parameters.encodings) || parameters.encodings.length === 0) parameters.encodings = [{}];
        parameters.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
        parameters.encodings[0].scaleResolutionDownBy = 1;
        parameters.degradationPreference = 'maintain-resolution';
        await sender.setParameters(parameters);
      } catch (err) {
        console.warn(
          '[DeviceStreams] The browser refused the sender settings; video may arrive at a lower resolution.',
          err,
        );
      }
    }
  }

  /** ゲストが放す。その pid の、その id だけ（他のプロセスの流れは閉じられない） */
  close(pid: string, id: unknown): boolean {
    const entry = this.find(pid, id);
    return entry ? this.end(entry, '', false) : false;
  }

  /** プロセスが終わった。その pid の流れを全部終える（機器と接続を残さない） */
  closeAll(pid: string): number {
    let n = 0;
    for (const entry of [...this.table.values()]) {
      if (entry.pid === pid && this.end(entry, '', false)) n += 1;
    }
    return n;
  }

  /** 利用者がホストの画面から止めた。開いたプロセスに知らせる */
  stop(pid: string, id: string): boolean {
    const entry = this.find(pid, id);
    return entry ? this.end(entry, 'Stopped by the user.', true) : false;
  }

  /** 圧縮を通らない 1 枚。ホストが持っている元の映像のトラックから取る */
  async grabFrame(pid: string, id: unknown, options: unknown): Promise<Blob> {
    const who = 'MetaOS.device (grabFrame)';
    const entry = this.find(pid, id);
    if (!entry || !entry.stream) throw new Error(`${who}: no such stream`);
    if (!entry.video) throw new Error(`${who}: this stream has no video`);
    const parsed = parseFrameOptions(options);
    if (!parsed.ok) throw new Error(`${who}: ${parsed.reason}`);
    return this.deps.grab(entry.stream, parsed.options);
  }

  /** つながっている機器の一覧。名前（label）は、利用者がホストに許可した後でないとブラウザが出さない */
  async listDevices(): Promise<Array<{ kind: string; label: string; deviceId: string; groupId: string }>> {
    const devices = await this.media('MetaOS.device.listDevices').enumerateDevices();
    return devices.map((d) => ({ kind: d.kind, label: d.label, deviceId: d.deviceId, groupId: d.groupId }));
  }

  /** 機器を使っている流れ（画面の表示用。古い順） */
  list(): OpenStreamRow[] {
    return [...this.table.values()]
      .filter((e) => e.stream !== null)
      .map((e) => ({ pid: e.pid, id: e.id, video: e.video, audio: e.audio, since: e.since }));
  }

  /** 表に在る流れの数（開いている途中のものを含む） */
  count(): number {
    return this.table.size;
  }
}

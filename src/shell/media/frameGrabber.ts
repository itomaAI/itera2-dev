/**
 * src/shell/media/frameGrabber.ts
 * Itera OS v2: ホストが持っているカメラの流れから、いまの 1 枚を画像にする（MetaOS.device の grabFrame。T-0971）
 *
 * ゲストへ渡す流れは RTCPeerConnection の圧縮を通る。こちらは元のトラックを `<video>` に映して canvas に写すので、
 * カメラの解像度のままで、圧縮の劣化が無い。`<video>` は流れごとに 1 つ持ち、流れが終わるときに手放す。
 */

import type { FrameOptions } from '../../api/DeviceStreams';

export class FrameGrabber {
  private readonly videos = new Map<MediaStream, Promise<HTMLVideoElement>>();

  /** 最初の 1 枚が出るまで待った `<video>`（流れごとに 1 つ） */
  private videoOf(stream: MediaStream): Promise<HTMLVideoElement> {
    const existing = this.videos.get(stream);
    if (existing) return existing;
    const ready = new Promise<HTMLVideoElement>((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.addEventListener('loadeddata', () => resolve(video), { once: true });
      video.addEventListener('error', () => reject(new Error('The camera stream cannot be shown.')), { once: true });
      video.srcObject = new MediaStream(stream.getVideoTracks());
      video.play().catch(reject);
    });
    this.videos.set(stream, ready);
    // 映せなかった流れは覚えない（次の呼び出しでやり直せるように）
    ready.catch(() => {
      if (this.videos.get(stream) === ready) this.videos.delete(stream);
    });
    return ready;
  }

  async grab(stream: MediaStream, options: FrameOptions): Promise<Blob> {
    const video = await this.videoOf(stream);
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) throw new Error('The camera has not produced a frame yet.');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The frame cannot be drawn in this browser.');
    context.drawImage(video, 0, 0, width, height);
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('The frame cannot be encoded.'))),
        options.type,
        options.quality,
      );
    });
  }

  release(stream: MediaStream): void {
    const ready = this.videos.get(stream);
    if (!ready) return;
    this.videos.delete(stream);
    ready.then(
      (video) => {
        video.pause();
        video.srcObject = null;
      },
      () => {},
    );
  }
}

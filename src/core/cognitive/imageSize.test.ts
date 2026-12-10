/**
 * src/core/cognitive/imageSize.test.ts
 * 画像の寸法を、ファイルの頭から読む（T-0754）。
 */

import { describe, expect, it } from 'vitest';
import { imageSizeOfBlob, readImageSize } from './imageSize';
import { gifHead, jpegHead, pngHead, webpHead } from './imageSizeFixtures';

const blobOf = (...parts: Uint8Array[]) => new Blob(parts as unknown as BlobPart[]);

describe('readImageSize: 頭から寸法を読む', () => {
  it('PNG・GIF', () => {
    expect(readImageSize(pngHead(8001, 10))).toEqual({ width: 8001, height: 10 });
    expect(readImageSize(pngHead(1, 70000))).toEqual({ width: 1, height: 70000 });
    expect(readImageSize(gifHead(640, 9000))).toEqual({ width: 640, height: 9000 });
  });

  it('WebP の 3 つの形（拡張・非可逆・可逆）', () => {
    expect(readImageSize(webpHead('VP8X', 12000, 3))).toEqual({ width: 12000, height: 3 });
    expect(readImageSize(webpHead('VP8 ', 1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(readImageSize(webpHead('VP8L', 16384, 9001))).toEqual({ width: 16384, height: 9001 });
    expect(readImageSize(webpHead('VP8L', 1, 1))).toEqual({ width: 1, height: 1 });
  });

  it('JPEG: SOF を探す。プログレッシブ（SOF2）も読む。DHT・ほかの区画は読み飛ばす', () => {
    expect(readImageSize(jpegHead(4000, 9000))).toEqual({ width: 4000, height: 9000 });
    expect(readImageSize(jpegHead(300, 200, { sof: 0xc2 }))).toEqual({ width: 300, height: 200 });
    const withTables = jpegHead(1234, 5678, {
      before: [
        [0xe1, 2000],
        [0xdb, 65],
        [0xc4, 30],
      ],
    });
    expect(readImageSize(withTables)).toEqual({ width: 1234, height: 5678 });
  });

  it('読めないものは null: 画像でない・途中で切れた・寸法 0・SOF の無い JPEG', () => {
    expect(readImageSize(new TextEncoder().encode('abc'))).toBeNull();
    expect(readImageSize(new Uint8Array(0))).toBeNull();
    expect(readImageSize(pngHead(100, 100).slice(0, 20))).toBeNull();
    expect(readImageSize(pngHead(0, 100))).toBeNull();
    expect(readImageSize(jpegHead(100, 100).slice(0, 12))).toBeNull();
    expect(readImageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0, 0, 0]))).toBeNull();
    expect(readImageSize(webpHead('VP8X', 10, 10).slice(0, 29))).toBeNull();
  });
});

describe('imageSizeOfBlob: Blob から', () => {
  it('頭だけで読める', async () => {
    expect(await imageSizeOfBlob(blobOf(pngHead(9000, 50), new Uint8Array(200_000)))).toEqual({
      width: 9000,
      height: 50,
    });
  });

  it('JPEG の SOF が頭（64 KB）より後ろに在れば、全体を読む', async () => {
    const far = jpegHead(8500, 400, {
      before: [
        [0xe1, 60000],
        [0xe2, 60000],
      ],
    });
    expect(far.length).toBeGreaterThan(64 * 1024);
    expect(readImageSize(far.slice(0, 64 * 1024))).toBeNull();
    expect(await imageSizeOfBlob(blobOf(far))).toEqual({ width: 8500, height: 400 });
  });

  it('画像でない大きなファイルは、全体を読まずに null', async () => {
    const blob = blobOf(new Uint8Array(300_000));
    let whole = 0;
    const original = blob.arrayBuffer.bind(blob);
    blob.arrayBuffer = () => {
      whole++;
      return original();
    };
    expect(await imageSizeOfBlob(blob)).toBeNull();
    expect(whole).toBe(0);
  });

  it('バイトを取り出せないものは null（投げない）', async () => {
    expect(await imageSizeOfBlob({ size: 10, type: 'image/png' } as any)).toBeNull();
  });
});

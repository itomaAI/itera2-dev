/**
 * src/core/cognitive/imageSize.ts
 * 画像の寸法（px）を、ファイルの頭から読む（T-0754）。復号はしない。
 *
 * 上流には、画像 1 枚の辺の長さに上限を持つものがある（超えると、その画像だけでなく要求ごと断られる）。
 * 送る前に寸法を知るために使う。読めるのは PNG・JPEG・GIF・WebP（寸法の上限を持つ上流が受け取る 4 種）。
 * 読めない形・壊れた頭は null —— 寸法が分からないものを、呼び手は止めない。
 */

export interface ImageSize {
  width: number;
  height: number;
}

/** 頭として最初に読む長さ。PNG・GIF・WebP は 30 バイトで足りる。JPEG は SOF までに EXIF などが挟まる */
const HEAD_BYTES = 64 * 1024;

const be16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const le16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const le24 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const be32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const ascii = (b: Uint8Array, i: number, text: string) => {
  for (let k = 0; k < text.length; k++) if (b[i + k] !== text.charCodeAt(k)) return false;
  return true;
};
const sized = (width: number, height: number): ImageSize | null => (width > 0 && height > 0 ? { width, height } : null);

function isJpeg(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

function pngSize(b: Uint8Array): ImageSize | null {
  if (b.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((v, i) => b[i] === v) || !ascii(b, 12, 'IHDR')) return null;
  return sized(be32(b, 16), be32(b, 20));
}

function gifSize(b: Uint8Array): ImageSize | null {
  if (b.length < 10 || !(ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))) return null;
  return sized(le16(b, 6), le16(b, 8));
}

function webpSize(b: Uint8Array): ImageSize | null {
  if (b.length < 30 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) return null;
  // 拡張形式: キャンバスの幅 − 1・高さ − 1 が 24 ビットずつ
  if (ascii(b, 12, 'VP8X')) return sized(le24(b, 24) + 1, le24(b, 27) + 1);
  // 可逆: 印 0x2f のあとに、幅 − 1・高さ − 1 が 14 ビットずつ
  if (ascii(b, 12, 'VP8L')) {
    if (b[20] !== 0x2f) return null;
    const width = 1 + (((b[22] & 0x3f) << 8) | b[21]);
    const height = 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6));
    return sized(width, height);
  }
  // 非可逆: フレームの頭（3 バイト）・開始の印 9d 01 2a のあとに、幅・高さが 14 ビットずつ
  if (ascii(b, 12, 'VP8 ')) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return sized(le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff);
  }
  return null;
}

function jpegSize(b: Uint8Array): ImageSize | null {
  if (!isJpeg(b)) return null;
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    // 詰めの 0xff
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // 長さを持たない印（TEM・RSTn・SOI）
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    // 画像の本体が始まった・終わった: その前に SOF が無かった
    if (marker === 0xda || marker === 0xd9) return null;
    const length = be16(b, i + 2);
    if (length < 2) return null;
    // SOF0〜SOF15（DHT 0xc4・JPG 0xc8・DAC 0xcc を除く）: 精度 1・高さ 2・幅 2
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 8 >= b.length) return null;
      return sized(be16(b, i + 7), be16(b, i + 5));
    }
    i += 2 + length;
  }
  return null;
}

/** バイト列の頭から寸法を読む。読めなければ null */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  return pngSize(bytes) ?? gifSize(bytes) ?? webpSize(bytes) ?? jpegSize(bytes);
}

/**
 * Blob の寸法。まず頭だけを読み、JPEG で SOF が頭に収まっていなければ全体を読む。
 * 読めなければ null（バイトを取り出せなかったときも。測れないことを、送れない理由にしない）。
 */
export async function imageSizeOfBlob(blob: Blob): Promise<ImageSize | null> {
  try {
    const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
    const size = readImageSize(head);
    if (size || blob.size <= HEAD_BYTES || !isJpeg(head)) return size;
    return readImageSize(new Uint8Array(await blob.arrayBuffer()));
  } catch {
    return null;
  }
}

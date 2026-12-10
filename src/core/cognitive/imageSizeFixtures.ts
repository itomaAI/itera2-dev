/**
 * src/core/cognitive/imageSizeFixtures.ts
 * 試験のための、寸法だけが正しい画像の頭（T-0754）。画素は持たない。
 */

const bytes = (...parts: Array<number[] | string>): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'string') for (const ch of p) out.push(ch.charCodeAt(0));
    else out.push(...p);
  }
  return new Uint8Array(out);
};
const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const zeros = (n: number) => new Array<number>(n).fill(0);

export function pngHead(width: number, height: number): Uint8Array {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    'IHDR',
    be32(width),
    be32(height),
    [8, 6, 0, 0, 0],
  );
}

export function gifHead(width: number, height: number): Uint8Array {
  return bytes('GIF89a', le16(width), le16(height), [0, 0, 0]);
}

/**
 * JPEG。`before` は SOF の前に挟む区画（印と、中身の長さ）。`sof` は SOF の印（既定 0xc0。0xc2 はプログレッシブ）
 */
export function jpegHead(
  width: number,
  height: number,
  opts: { before?: Array<[marker: number, payload: number]>; sof?: number } = {},
): Uint8Array {
  const parts: Array<number[] | string> = [[0xff, 0xd8]];
  for (const [marker, payload] of opts.before ?? [[0xe0, 14]]) {
    parts.push([0xff, marker], be16(payload + 2), zeros(payload));
  }
  parts.push([0xff, opts.sof ?? 0xc0], be16(17), [8], be16(height), be16(width), [3], zeros(9));
  parts.push([0xff, 0xda], be16(2));
  return bytes(...parts);
}

export function webpHead(kind: 'VP8X' | 'VP8 ' | 'VP8L', width: number, height: number): Uint8Array {
  const riff = (chunk: number[]) => bytes('RIFF', [0, 0, 0, 0], 'WEBP', kind, [0, 0, 0, 0], chunk);
  if (kind === 'VP8X') return riff([0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]);
  if (kind === 'VP8 ') return riff([0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height)]);
  const v = (width - 1) | ((height - 1) << 14);
  return riff([0x2f, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff, ...zeros(5)]);
}

/**
 * src/core/cognitive/Renderer.imageDimensions.test.ts
 * 画像の辺の上限の門（T-0754）。
 *
 * Anthropic は、辺が上限を超える画像が 1 枚でも入っていると、要求ごと断る。履歴は毎回送り直すので、会話が死ぬ。
 * 送る直前に寸法を見て、超える画像は注記に替える（容量の門と同じ型）。約束:
 *   1. 見るのは、実際に送るバイトの寸法。上限は 1 枚 8000 px、要求の画像が 20 枚を超えると 3000 px
 *   2. 寸法が分からないもの・画像でないもの・上限を持たない上流は、止めない
 *   3. 中継の Files 経路: 超える画像は上げない。上げてある画像は、控えの寸法（無ければ VFS の実体）で見る
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelayTransport } from './adapters/BaseAdapter';
import { gifHead, jpegHead, pngHead, webpHead } from './imageSizeFixtures';
import { LlmMediaError, type LlmRequest, type RenderEnv } from './LlmRequest';
import { agentMediaNotice, buildOversizedImageNotice } from './Projector';
import { AnthropicRenderer, GeminiRenderer, OpenAIRenderer, countImages } from './Renderer';

const GUEST = { type: 'app', id: 'pure_chat' } as any;

/** パス → 中身。readBlob を呼ばれた回数も数える */
function fakeVfs(files: Record<string, Uint8Array>) {
  const reads: string[] = [];
  const vfs = {
    exists: (_p: unknown, path: string) => path in files,
    stat: (_p: unknown, path: string) => ({ size: files[path]?.length ?? 0 }),
    readBlob: async (_p: unknown, path: string) => {
      reads.push(path);
      return new Blob([files[path] as unknown as BlobPart]);
    },
  } as any;
  return { vfs, reads };
}

const env = (vfs: any, extra: Partial<RenderEnv> = {}): RenderEnv => ({
  vfs,
  principal: GUEST,
  mediaFallback: agentMediaNotice,
  ...extra,
});

const image = (path: string, mimeType = 'image/png') => ({ media: { path, mimeType } as any });
const ask = (...parts: any[]): LlmRequest => ({ messages: [{ role: 'user', parts: [{ text: 'これ' }, ...parts] }] });
/** Anthropic の本文の、最初のメッセージの部品（文の部品 1 つ目は「これ」） */
const partsOf = (out: any) => out.messages[0].content.slice(1);
const isNotice = (part: any) => part.type === 'text' && part.text.includes('was NOT sent');
/** base64 にする所は差し替える（試験の環境に FileReader が無い。ほかの試験と同じ型） */
const stubbed = <T>(renderer: T): T => {
  (renderer as any)._blobToBase64 = async () => 'QUJD';
  return renderer;
};

describe('Anthropic: 辺が上限を超える画像は、送らずに注記に替える', () => {
  const anthropic = () => stubbed(new AnthropicRenderer(undefined));

  it('8000 px ちょうどは送る。8001 px は、幅でも高さでも送らない', async () => {
    const { vfs } = fakeVfs({
      'a.png': pngHead(8000, 8000),
      'wide.png': pngHead(8001, 10),
      'tall.png': pngHead(10, 8001),
    });
    const out = await anthropic().render(ask(image('a.png'), image('wide.png'), image('tall.png')), env(vfs));
    const [a, wide, tall] = partsOf(out);
    expect(a).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
    expect(wide).toEqual({
      type: 'text',
      text: "\n[System: The image 'wide.png' was NOT sent. It is 8001x10 px, and this model accepts at most 8000 px per side. Crop the part you need or scale it down, save the result as a new file, and attach that file.]\n",
    });
    expect(tall.text).toContain("'tall.png' was NOT sent. It is 10x8001 px");
  });

  it('JPEG・GIF・WebP も同じ', async () => {
    const { vfs } = fakeVfs({
      'a.jpg': jpegHead(9000, 100),
      'a.gif': gifHead(100, 9000),
      'a.webp': webpHead('VP8X', 9000, 9000),
      'ok.jpg': jpegHead(1200, 900),
    });
    const out = await anthropic().render(
      ask(
        image('a.jpg', 'image/jpeg'),
        image('a.gif', 'image/gif'),
        image('a.webp', 'image/webp'),
        image('ok.jpg', 'image/jpeg'),
      ),
      env(vfs),
    );
    expect(partsOf(out).map(isNotice)).toEqual([true, true, true, false]);
  });

  it('代わりの文（mediaFallback）が無い呼び手には、寸法と上限を持って失敗する', async () => {
    const { vfs } = fakeVfs({ 'wide.png': pngHead(8001, 10) });
    const error = await anthropic()
      .render(ask(image('wide.png')), { vfs, principal: GUEST })
      .catch((e) => e);
    expect(error).toBeInstanceOf(LlmMediaError);
    expect(error.failure).toEqual({ reason: 'dimensions', width: 8001, height: 10, limitPx: 8000 });
    expect(error.message).toContain('8001x10 px');
  });

  it('要求の画像が 20 枚を超えると、上限は 3000 px。20 枚までは 8000 px のまま', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 21; i++) files[`s${i}.png`] = pngHead(3001, 3001);
    const { vfs } = fakeVfs(files);
    const all = Object.keys(files).map((p) => image(p));

    const twenty = await anthropic().render(ask(...all.slice(0, 20)), env(vfs));
    expect(partsOf(twenty).filter(isNotice)).toHaveLength(0);

    const twentyOne = await anthropic().render(ask(...all), env(vfs));
    const notices = partsOf(twentyOne);
    expect(notices.filter(isNotice)).toHaveLength(21);
    expect(notices[0].text).toBe(
      "\n[System: The image 's0.png' was NOT sent. It is 3001x3001 px, and this model accepts at most 3000 px per side for a request that holds more than 20 images (this conversation holds 21). Crop the part you need or scale it down, save the result as a new file, and attach that file.]\n",
    );
  });

  it('21 枚でも、3000 px までの画像は送る。枚数は、メッセージをまたいで数える', async () => {
    const files: Record<string, Uint8Array> = { 'big.png': pngHead(3001, 100) };
    for (let i = 0; i < 20; i++) files[`s${i}.png`] = pngHead(3000, 3000);
    const { vfs } = fakeVfs(files);
    const small = Object.keys(files)
      .filter((p) => p !== 'big.png')
      .map((p) => image(p));
    const request: LlmRequest = {
      messages: [
        { role: 'user', parts: [{ text: '前' }, ...small.slice(0, 11)] },
        { role: 'model', parts: [{ text: 'はい' }] },
        { role: 'user', parts: [{ text: '後' }, ...small.slice(11), image('big.png')] },
      ],
    };
    expect(countImages(request)).toBe(21);
    const out = await anthropic().render(request, env(vfs));
    const first = out.messages[0].content.slice(1);
    const last = out.messages[2].content.slice(1);
    expect(first.filter(isNotice)).toHaveLength(0);
    expect(last.map(isNotice)).toEqual([...new Array(9).fill(false), true]);
  });

  it('寸法が分からない画像・画像でない添付は止めない', async () => {
    const { vfs } = fakeVfs({
      'odd.png': new TextEncoder().encode('abc'),
      'doc.pdf': pngHead(9000, 9000),
    });
    const out = await anthropic().render(ask(image('odd.png'), image('doc.pdf', 'application/pdf')), env(vfs));
    const [odd, doc] = partsOf(out);
    expect(odd.type).toBe('image');
    expect(doc.type).toBe('document');
  });
});

describe('上限を持たない上流は、寸法を見ない', () => {
  it('OpenAI は 9000 px の画像をそのまま送る。Gemini も寸法では断らない', async () => {
    const { vfs } = fakeVfs({ 'big.png': pngHead(9000, 9000) });
    const openai = await stubbed(new OpenAIRenderer(undefined)).render(ask(image('big.png')), env(vfs));
    expect(JSON.stringify(openai)).not.toContain('NOT sent');
    expect(JSON.stringify(openai)).toContain('image_url');
    // 鍵の無い Gemini は上げられずに注記になるが、その訳は鍵であって寸法ではない
    const gemini = await stubbed(new GeminiRenderer(undefined, '')).render(ask(image('big.png')), env(vfs));
    expect(JSON.stringify(gemini)).not.toContain('px per side');
  });
});

describe('Anthropic の中継の Files 経路', () => {
  const relay = (): RelayTransport => ({
    baseUrl: 'https://relay.example/llm',
    getAuthHeaders: async () => ({ Authorization: 'Bearer t' }),
  });
  const viaRelay = () => stubbed(new AnthropicRenderer(undefined, relay()));
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'file_new' }), { status: 200 }));
    globalThis.fetch = fetchMock as any;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('上限を超える画像は、上げない', async () => {
    const { vfs } = fakeVfs({ 'wide.png': pngHead(8001, 10) });
    const part = image('wide.png');
    const out = await viaRelay().render(ask(part), env(vfs));
    expect(partsOf(out).map(isNotice)).toEqual([true]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(part.media.metadata).toBeUndefined();
  });

  it('上げた画像の寸法を、控えに持つ', async () => {
    const { vfs } = fakeVfs({ 'ok.png': pngHead(100, 50) });
    const part = image('ok.png');
    const out = await viaRelay().render(ask(part), env(vfs));
    expect(partsOf(out)).toEqual([{ type: 'image', source: { type: 'file', file_id: 'file_new' } }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(part.media.metadata.relay.anthropic).toEqual({ fileId: 'file_new', image: { width: 100, height: 50 } });
  });

  it('上げてある画像は、控えの寸法で見る（ファイルを読まない）。上限は枚数で動く', async () => {
    const files: Record<string, Uint8Array> = {};
    const parts: any[] = [];
    for (let i = 0; i < 21; i++) {
      files[`s${i}.png`] = pngHead(3001, 3001);
      const part = image(`s${i}.png`);
      part.media.metadata = { relay: { anthropic: { fileId: `file_${i}`, image: { width: 3001, height: 3001 } } } };
      parts.push(part);
    }
    const { vfs, reads } = fakeVfs(files);

    const twenty = await viaRelay().render(ask(...parts.slice(0, 20)), env(vfs));
    expect(partsOf(twenty).filter(isNotice)).toHaveLength(0);
    expect(partsOf(twenty)[0]).toEqual({ type: 'image', source: { type: 'file', file_id: 'file_0' } });

    const twentyOne = await viaRelay().render(ask(...parts), env(vfs));
    expect(partsOf(twentyOne).filter(isNotice)).toHaveLength(21);
    expect(reads).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('寸法の控えが無い（門が入る前に上げた）画像は、VFS の実体から測って控える。超えていれば送らない', async () => {
    const { vfs, reads } = fakeVfs({ 'old.png': pngHead(9000, 100) });
    const part = image('old.png');
    part.media.metadata = { relay: { anthropic: { fileId: 'file_old' } } };

    const first = await viaRelay().render(ask(part), env(vfs));
    expect(partsOf(first).map(isNotice)).toEqual([true]);
    expect(part.media.metadata.relay.anthropic).toEqual({ fileId: 'file_old', image: { width: 9000, height: 100 } });
    expect(reads).toEqual(['old.png']);

    const second = await viaRelay().render(ask(part), env(vfs));
    expect(partsOf(second).map(isNotice)).toEqual([true]);
    expect(reads).toEqual(['old.png']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('控えが無く、実体も無い・測れないなら、止めずに送る', async () => {
    const { vfs } = fakeVfs({ 'odd.png': new TextEncoder().encode('abc') });
    const gone = image('gone.png');
    gone.media.metadata = { relay: { anthropic: { fileId: 'file_gone' } } };
    const odd = image('odd.png');
    odd.media.metadata = { relay: { anthropic: { fileId: 'file_odd' } } };
    const out = await viaRelay().render(ask(gone, odd), env(vfs));
    expect(partsOf(out)).toEqual([
      { type: 'image', source: { type: 'file', file_id: 'file_gone' } },
      { type: 'image', source: { type: 'file', file_id: 'file_odd' } },
    ]);
    expect(odd.media.metadata.relay.anthropic).toEqual({ fileId: 'file_odd' });
  });
});

describe('注記の文', () => {
  it('寸法・上限・次の手を書く。上限の訳は、在るときだけ', () => {
    expect(buildOversizedImageNotice('p/a.png', { width: 1, height: 9000, limitPx: 8000 })).toBe(
      "\n[System: The image 'p/a.png' was NOT sent. It is 1x9000 px, and this model accepts at most 8000 px per side. Crop the part you need or scale it down, save the result as a new file, and attach that file.]\n",
    );
    expect(
      agentMediaNotice(
        { path: 'p/a.png', mimeType: 'image/png' },
        {
          reason: 'dimensions',
          width: 2500,
          height: 300,
          limitPx: 2000,
          note: 'X',
        },
      ),
    ).toContain('at most 2000 px per side for X.');
  });
});

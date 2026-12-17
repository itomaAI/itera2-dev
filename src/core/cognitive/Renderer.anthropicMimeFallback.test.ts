/**
 * src/core/cognitive/Renderer.anthropicMimeFallback.test.ts
 *
 * Anthropic の埋め込みの塊で、MIME が取れない（添付の mimeType も blob.type も空）とき、
 * media_type を空にせず `application/octet-stream` に落とす（T-1439。ミャク楽の Renderer と同じ）。
 *
 * 注: render() を通すと、MIME の空な添付は手前の門（checkMediaSupport の isSupportedMimeType）で
 * 'mime' として断られ、ここまで来ない。なのでこの試験は resolveMedia を直に呼んで、塊の作り方だけを見る。
 */

import { describe, expect, it } from 'vitest';
import type { RenderEnv } from './LlmRequest';
import { AnthropicRenderer } from './Renderer';

const GUEST = { type: 'app', id: 'pure_chat' } as any;

function vfsWithUntypedBlob() {
  return {
    exists: () => true,
    stat: () => ({ size: 3 }),
    readBlob: async () => new Blob(['abc']), // type は ''
  } as any;
}

const env = (): RenderEnv => ({ vfs: vfsWithUntypedBlob(), principal: GUEST });

describe('Anthropic の埋め込み: MIME が取れないとき', () => {
  for (const mimeType of ['', undefined]) {
    it(`添付の mimeType が ${JSON.stringify(mimeType)}・blob.type も空なら application/octet-stream の document`, async () => {
      const renderer = new AnthropicRenderer(undefined);
      // base64 にする所は差し替える（試験の環境に FileReader が無い。ほかの試験と同じ型）
      (renderer as any)._blobToBase64 = async () => 'QUJD';
      const out = await (renderer as any).resolveMedia({ path: 'data/blob.bin', mimeType }, env());

      expect(out.ok).toBe(true);
      expect(out.value.type).toBe('document');
      expect(out.value.source.type).toBe('base64');
      expect(out.value.source.media_type).toBe('application/octet-stream');
    });
  }
});

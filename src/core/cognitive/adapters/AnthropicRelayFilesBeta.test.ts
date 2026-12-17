/**
 * src/core/cognitive/adapters/AnthropicRelayFilesBeta.test.ts
 *
 * 中継（運営の鍵）で Anthropic を呼ぶとき、生成の要求に `anthropic-beta: files-api-2025-04-14` を付ける（T-1439）。
 *
 * 理由: 中継があるとき、Renderer は添付を中継の Files API へ上げ、本文には `source: { type: 'file', file_id }`
 * の塊を置く（Renderer の _resolveAnthropicViaRelay）。file_id を参照する生成の要求には、この beta の見出しが要る。
 * 利用者の鍵で直接叩く経路は、添付を本文へ base64 で載せるので、付けない（その経路の振る舞いは変えない）。
 * ミャク楽の AnthropicAdapter と同じ。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AnthropicAdapter } from './AnthropicAdapter';
import type { RelayTransport } from './BaseAdapter';

const RELAY = 'https://asia-northeast1-itera2.cloudfunctions.net/llmProxy';

let calls: { url: string; headers: Record<string, string> }[] = [];

/** 中身の無い SSE を返す。見たいのは送信側の見出しだけ。 */
function emptyStream(): any {
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () => ({ done: true, value: undefined }),
          cancel: async () => {},
          releaseLock() {},
        };
      },
    },
  };
}

function relay(): RelayTransport {
  return {
    baseUrl: RELAY,
    getAuthHeaders: async () => ({ Authorization: 'Bearer TOKEN' }),
    strictOpenAISchema: true,
  };
}

const noop = () => {};

beforeEach(() => {
  calls = [];
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), headers: (init?.headers || {}) as Record<string, string> });
    return emptyStream();
  }) as any;
});

describe('Anthropic の生成の要求と Files API の beta 見出し', () => {
  it('中継のときは anthropic-beta: files-api-2025-04-14 を付ける', async () => {
    const adapter = new AnthropicAdapter('', 'smart', {}, null, relay());
    await adapter.generateStream({ system: 's', messages: [] }, noop);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${RELAY}/v1/messages`);
    expect(calls[0].headers['anthropic-beta']).toBe('files-api-2025-04-14');
  });

  it('利用者の鍵で直接叩くときは付けない', async () => {
    const adapter = new AnthropicAdapter('sk-ant-user-key', 'claude-sonnet-5', {}, null);
    await adapter.generateStream({ system: 's', messages: [] }, noop);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].headers['anthropic-beta']).toBeUndefined();
  });
});

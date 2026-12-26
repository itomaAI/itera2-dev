/**
 * src/core/cognitive/adapters/AnthropicSampling.test.ts
 *
 * Anthropic へ送るサンプリングの引数（temperature / top_p / top_k）を固定する（T-1478）。
 *
 * 設定（llm.json）に書いて在るときだけ送る。何も書いていなければ、どれも送らない（既定の 1.0 を付けない）。
 * Claude Opus 5.6・Sonnet 5.6 は、これらが要求に在ると 400 を返し得る（2026-12 の移行の手引き）。
 * 思考（thinking / output_config）を設定したときは、書いて在っても送らない（前からの動き）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AnthropicAdapter } from './AnthropicAdapter';

let bodies: any[] = [];
const originalFetch = globalThis.fetch;

/** 中身の無い SSE を返す。見たいのは送信側なので、応答は空で足りる。 */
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

const noop = () => {};
const send = async (config: Record<string, any>) => {
  const adapter = new AnthropicAdapter('sk-ant-user-key', 'claude-opus-5-6', config, null);
  await adapter.generateStream({ system: 's', messages: [] }, noop);
  expect(bodies).toHaveLength(1);
  return bodies[0];
};

beforeEach(() => {
  bodies = [];
  globalThis.fetch = vi.fn(async (_url: any, init: any) => {
    bodies.push(init?.body ? JSON.parse(init.body) : null);
    return emptyStream();
  }) as any;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Anthropic のサンプリングの引数', () => {
  it('設定に無ければ、temperature / top_p / top_k を送らない', async () => {
    const body = await send({});
    expect('temperature' in body).toBe(false);
    expect('top_p' in body).toBe(false);
    expect('top_k' in body).toBe(false);
    expect(body.max_tokens).toBe(8192);
  });

  it('設定の値が null（一覧の既定の形）でも、送らない', async () => {
    const body = await send({ temperature: null, max_tokens: null });
    expect('temperature' in body).toBe(false);
    expect(body.max_tokens).toBe(8192);
  });

  it('設定に書いた temperature は、その値で送る', async () => {
    const body = await send({ temperature: 0.2 });
    expect(body.temperature).toBe(0.2);
    expect('top_p' in body).toBe(false);
  });

  it('top_p だけを書いたときに、temperature を足さない', async () => {
    const body = await send({ top_p: 0.9 });
    expect(body.top_p).toBe(0.9);
    expect('temperature' in body).toBe(false);
  });

  it('思考を設定したときは、書いて在っても送らない', async () => {
    const body = await send({ temperature: 0.2, top_p: 0.9, top_k: 5, thinking: { type: 'adaptive' } });
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect('temperature' in body).toBe(false);
    expect('top_p' in body).toBe(false);
    expect('top_k' in body).toBe(false);
  });
});

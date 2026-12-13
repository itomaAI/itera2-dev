/**
 * src/core/cognitive/adapters/BaseAdapter.timeoutConfig.test.ts
 *
 * ストリームの見張りの 2 つの上限を llm.json で変える（T-1418）。
 *
 * 守りたいこと:
 *   1. 鍵が無い・読めない値のときは、既定（STREAM_FIRST_CHUNK_TIMEOUT_MS・STREAM_IDLE_TIMEOUT_MS）のまま
 *   2. 正の数（秒）なら、その値で見張る。値に上限は置かない（setTimeout の限りで止めるだけ）
 *   3. 時間切れの文言に、伸ばす鍵の名前が出る
 *   4. 2 つの鍵は API の引数ではない: OpenRouter / custom の素通しでも送らない
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  BaseLLMAdapter,
  FIRST_CHUNK_TIMEOUT_KEY,
  STREAM_IDLE_TIMEOUT_KEY,
  STREAM_FIRST_CHUNK_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_MS,
  resolveStreamTimeouts,
  type LlmResult,
} from './BaseAdapter';
import { OpenAIAdapter } from './OpenAIAdapter';

/** 塊の文字列に `TEXT` を含むものを本文とみなす（BaseAdapter.idle.test.ts と同じ代役） */
class Probe extends BaseLLMAdapter {
  protected async stream(): Promise<LlmResult> {
    return { provider: 'probe', model: 'probe', usage: null, stopReason: null };
  }
  async collect(reader: any): Promise<string[]> {
    const out: string[] = [];
    for await (const chunk of this.monitorStream(reader)) {
      const s = new TextDecoder().decode(chunk);
      if (s.includes('TEXT')) this.markContentStarted();
      out.push(s);
    }
    return out;
  }
}

/** 次の read が解決する時刻を決められる reader の代役。cancel は待っている read を done で解決する */
function scriptedReader(steps: Array<{ at: number; text?: string; done?: boolean }>) {
  let i = 0;
  let cancelled = false;
  let pending: ((v: { done: boolean; value?: Uint8Array }) => void) | null = null;
  const start = Date.now();
  return {
    read: () =>
      new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
        if (cancelled || i >= steps.length) return resolve({ done: true });
        const s = steps[i++];
        const wait = Math.max(0, start + s.at - Date.now());
        pending = resolve;
        setTimeout(() => {
          if (pending !== resolve) return;
          pending = null;
          resolve(s.done ? { done: true } : { done: false, value: new TextEncoder().encode(s.text || '') });
        }, wait);
      }),
    cancel: async () => {
      cancelled = true;
      const p = pending;
      pending = null;
      if (p) p({ done: true });
    },
    releaseLock() {},
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('resolveStreamTimeouts', () => {
  it('鍵が無ければ既定', () => {
    const defaults = { firstMs: STREAM_FIRST_CHUNK_TIMEOUT_MS, idleMs: STREAM_IDLE_TIMEOUT_MS };
    expect(resolveStreamTimeouts(undefined)).toEqual(defaults);
    expect(resolveStreamTimeouts(null)).toEqual(defaults);
    expect(resolveStreamTimeouts({})).toEqual(defaults);
  });

  it('正の数（秒）はミリ秒にする。小数も使う', () => {
    expect(resolveStreamTimeouts({ [FIRST_CHUNK_TIMEOUT_KEY]: 1800, [STREAM_IDLE_TIMEOUT_KEY]: 1.5 })).toEqual({
      firstMs: 1_800_000,
      idleMs: 1500,
    });
  });

  it('読めない値（null・文字・0・負・NaN・Infinity）は既定', () => {
    for (const bad of [null, '1800', 0, -5, NaN, Infinity, true, {}]) {
      expect(resolveStreamTimeouts({ [FIRST_CHUNK_TIMEOUT_KEY]: bad, [STREAM_IDLE_TIMEOUT_KEY]: bad })).toEqual({
        firstMs: STREAM_FIRST_CHUNK_TIMEOUT_MS,
        idleMs: STREAM_IDLE_TIMEOUT_MS,
      });
    }
  });

  it('値に上限は置かない。setTimeout の限り（2^31−1 ms）を超える値だけ、そこで止める', () => {
    expect(resolveStreamTimeouts({ [FIRST_CHUNK_TIMEOUT_KEY]: 86_400 }).firstMs).toBe(86_400_000);
    expect(resolveStreamTimeouts({ [FIRST_CHUNK_TIMEOUT_KEY]: 1e12 }).firstMs).toBe(2_147_483_647);
  });

  it('0 に丸まる小さな値でも 1 ms は残す（即時に鳴らさない）', () => {
    expect(resolveStreamTimeouts({ [STREAM_IDLE_TIMEOUT_KEY]: 0.0001 }).idleMs).toBe(1);
  });
});

describe('monitorStream は設定の上限で見張る', () => {
  it('最初の出力までの上限を伸ばすと、既定を超えて無音でも切らない', async () => {
    vi.useFakeTimers();
    const at = STREAM_FIRST_CHUNK_TIMEOUT_MS + 300_000;
    const r = scriptedReader([
      { at, text: 'TEXT a' },
      { at: at + 10, done: true },
    ]);
    const p = new Probe({ [FIRST_CHUNK_TIMEOUT_KEY]: 1800 }, null, null).collect(r);
    await vi.advanceTimersByTimeAsync(at + 20);
    await expect(p).resolves.toEqual(['TEXT a']);
  });

  it('伸ばした上限も超えたら切る。文言に秒数と鍵の名前が出る', async () => {
    vi.useFakeTimers();
    const r = scriptedReader([{ at: 1_900_000, text: 'TEXT late' }]);
    const p = new Probe({ [FIRST_CHUNK_TIMEOUT_KEY]: 1800 }, null, null).collect(r);
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(1_800_010);
    const error = await caught;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('1800 seconds (before the first chunk)');
    expect(error.message).toContain(FIRST_CHUNK_TIMEOUT_KEY);
  });

  it('流れ始めた後の上限を伸ばすと、既定の 30 秒を超える途中の無音でも切らない', async () => {
    vi.useFakeTimers();
    const r = scriptedReader([
      { at: 10, text: 'TEXT a' },
      { at: 10 + 90_000, text: 'TEXT b' },
      { at: 10 + 90_010, done: true },
    ]);
    const p = new Probe({ [STREAM_IDLE_TIMEOUT_KEY]: 120 }, null, null).collect(r);
    await vi.advanceTimersByTimeAsync(10 + 90_020);
    await expect(p).resolves.toEqual(['TEXT a', 'TEXT b']);
  });

  it('流れ始めた後の上限を縮めると、その秒数で切る。文言に鍵の名前が出る', async () => {
    vi.useFakeTimers();
    const r = scriptedReader([
      { at: 10, text: 'TEXT a' },
      { at: 10 + 20_000, text: 'TEXT b' },
    ]);
    const p = new Probe({ [STREAM_IDLE_TIMEOUT_KEY]: 5 }, null, null).collect(r);
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(10 + 5_010);
    const error = await caught;
    expect(error.message).toContain('5 seconds.');
    expect(error.message).toContain(STREAM_IDLE_TIMEOUT_KEY);
  });
});

describe('2 つの鍵は API の引数ではない', () => {
  async function sentBody(baseUrl: string, config: Record<string, unknown>): Promise<any> {
    let body: any = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        body = JSON.parse(init.body);
        throw new Error('stop after capture');
      }),
    );
    const adapter = new OpenAIAdapter('k', 'some-model', baseUrl, config, null);
    await adapter.generateStream([{ role: 'user', content: 'hi' }], () => {}).catch(() => {});
    return body;
  }

  it('custom（OpenAI 互換）の素通しでも送らない。ほかの鍵は今までどおり送る', async () => {
    const body = await sentBody('http://localhost:11434/v1', {
      [FIRST_CHUNK_TIMEOUT_KEY]: 1800,
      [STREAM_IDLE_TIMEOUT_KEY]: 120,
      top_k: 40,
    });
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty(FIRST_CHUNK_TIMEOUT_KEY);
    expect(body).not.toHaveProperty(STREAM_IDLE_TIMEOUT_KEY);
    expect(body.top_k).toBe(40);
  });

  it('OpenRouter でも送らない', async () => {
    // OpenRouter の経路は HTTP-Referer に window.location を読む（試験の環境は node）
    vi.stubGlobal('window', { location: { href: 'http://localhost/' } });
    const body = await sentBody('https://openrouter.ai/api/v1', {
      [FIRST_CHUNK_TIMEOUT_KEY]: 1800,
      [STREAM_IDLE_TIMEOUT_KEY]: 120,
    });
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty(FIRST_CHUNK_TIMEOUT_KEY);
    expect(body).not.toHaveProperty(STREAM_IDLE_TIMEOUT_KEY);
  });
});

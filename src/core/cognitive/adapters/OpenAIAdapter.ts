/**
 * src/core/cognitive/adapters/OpenAIAdapter.ts
 * Itera OS v2: OpenAI / Local (Ollama, LM Studio) API Adapter
 */

import {
  BaseLLMAdapter,
  filterNestedObject,
  type LlmConfig,
  type LlmResult,
  type LlmUsage,
  type RelayTransport,
} from './BaseAdapter';
import type { SystemLogger } from '../../state/SystemLogger';

export class OpenAIAdapter extends BaseLLMAdapter {
  private apiKey: string;
  private modelName: string;
  private baseUrl: string;

  constructor(
    apiKey: string,
    modelName: string = 'gpt-4o',
    baseUrl: string = 'https://api.openai.com/v1',
    config: LlmConfig = {},
    logger: SystemLogger | null = null,
    relay: RelayTransport | null = null,
  ) {
    super(config, logger, relay);
    this.apiKey = apiKey;
    this.modelName = modelName;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  protected async stream(messages: any, onChunk: (text: string) => void, signal?: AbortSignal): Promise<LlmResult> {
    // 中継（運営の鍵）を使うときは経路を中継の /v1/chat/completions に替える（本文の形式は同じ）
    const url = this.relay ? this.relayUrl('/v1/chat/completions') : `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.relay) {
      // 利用者の鍵は使わない。中継が運営の鍵を付け直す
      Object.assign(headers, await this.relayAuthHeaders());
    } else if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    if (!this.relay && this.baseUrl.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = window.location.href;
      headers['X-Title'] = 'Itera OS v2';
    }

    // 中継の上流は本家 OpenAI なので、素通しではなく既定の絞り込みを働かせる
    const isOpenRouterOrCustom = this.relay
      ? !this.relay.strictOpenAISchema
      : this.baseUrl.includes('openrouter.ai') || !this.baseUrl.includes('api.openai.com');

    const OPENAI_ALLOWED_STRUCTURE = {
      temperature: null,
      max_tokens: null,
      max_completion_tokens: null,
      reasoning_effort: null,
      reasoning: {
        effort: null,
      },
      text: {
        verbosity: null,
      },
      response_format: null,
      seed: null,
      top_p: null,
      frequency_penalty: null,
      presence_penalty: null,
      stop: null,
      user: null,
    };

    // thinkingTag は OS 内部のスイッチ（システムプロンプトの組み立て用）であり、API パラメータではない。
    // firstChunkTimeoutSec・streamIdleTimeoutSec も OS 内部のスイッチ（ストリームの見張りの上限。BaseAdapter・T-1418）
    const RESERVED_INTERNAL_KEYS = [
      'model',
      'generationConfig',
      'providerOptions',
      'network',
      'thinkingTag',
      'firstChunkTimeoutSec',
      'streamIdleTimeoutSec',
    ];

    const payload: any = {
      model: this.modelName,
      messages: messages,
      stream: true,
      // ★ OpenAI最新仕様: ストリームの最後に usage を含めるオプション
      stream_options: { include_usage: true },
      temperature: this.config.temperature ?? 1.0,
    };

    if (this.config.maxOutputTokens) {
      payload.max_tokens = this.config.maxOutputTokens;
    }

    if (isOpenRouterOrCustom) {
      // OpenRouter / Custom: 予約キー以外を完全パススルー
      for (const [key, val] of Object.entries(this.config)) {
        if (!RESERVED_INTERNAL_KEYS.includes(key) && val !== null) {
          payload[key] = val;
        }
      }
    } else {
      // 本家 OpenAI: 階層テンプレートによるネストフィルタリング＆マージ
      const filteredConfig = filterNestedObject(this.config, OPENAI_ALLOWED_STRUCTURE);
      Object.assign(payload, filteredConfig);

      // 思考モデル / reasoning 有効時は 400 エラー回避のためサンプリングパラメータを自動削除
      const hasReasoning = Boolean(
        payload.reasoning_effort ||
        payload.reasoning ||
        this.modelName.startsWith('o1') ||
        this.modelName.startsWith('o3'),
      );
      if (hasReasoning) {
        delete payload.temperature;
        delete payload.top_p;
        delete payload.frequency_penalty;
        delete payload.presence_penalty;
      }
    }

    const response = await this.postForStream(url, headers, payload, signal);

    await this.checkError(response, 'OpenAI');

    const reader = response.body!.getReader();
    // usage の塊は最後に 1 回来る（include_usage）。毎回付けてくる互換サーバーもあるので、最後に見たものを採る
    let usage: LlmUsage | null = null;
    let stopReason: string | null = null;

    try {
      for await (const line of this.readSSELines(reader, signal)) {
        const trimmedLine = line.trim();
        if (!trimmedLine || !trimmedLine.startsWith('data: ')) continue;

        const dataStr = trimmedLine.substring(6);

        if (dataStr === '[DONE]') break;

        try {
          const data = JSON.parse(dataStr);

          // ★ OpenAIの include_usage: true 時のトークン消費量抽出
          if (data.usage) {
            const grossPrompt = data.usage.prompt_tokens || 0;
            const promptDetails = data.usage.prompt_tokens_details || {};
            const cached = promptDetails.cached_tokens || 0;
            const cacheWrite = promptDetails.cache_write_tokens || 0;
            usage = {
              input: Math.max(0, grossPrompt - cached - cacheWrite),
              cached: cached,
              cacheWrite: cacheWrite,
              output: data.usage.completion_tokens || 0,
              total: data.usage.total_tokens || grossPrompt + (data.usage.completion_tokens || 0),
            };
          }

          const finishReason = data.choices?.[0]?.finish_reason;
          if (typeof finishReason === 'string' && finishReason) stopReason = finishReason;

          const delta = data.choices?.[0]?.delta;
          if (delta && delta.content) {
            this.markContentStarted();
            onChunk(delta.content);
          }
        } catch (e) {
          console.warn('[OpenAIAdapter] Stream Parse Warning:', e, dataStr);
        }
      }
      return { provider: 'openai_compatible', model: this.modelName, usage, stopReason };
    } finally {
      reader.releaseLock();
    }
  }
}

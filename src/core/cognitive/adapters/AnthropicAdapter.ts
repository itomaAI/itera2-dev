/**
 * src/core/cognitive/adapters/AnthropicAdapter.ts
 * Itera OS v2: Anthropic API Adapter
 */

import { BaseLLMAdapter, filterNestedObject, type LlmConfig, type LlmResult, type RelayTransport } from './BaseAdapter';
import type { SystemLogger } from '../../state/SystemLogger';

export class AnthropicAdapter extends BaseLLMAdapter {
  private apiKey: string;
  private modelName: string;

  constructor(
    apiKey: string,
    modelName: string = 'claude-3-5-sonnet-20241022',
    config: LlmConfig = {},
    logger: SystemLogger | null = null,
    relay: RelayTransport | null = null,
  ) {
    super(config, logger, relay);
    this.apiKey = apiKey;
    this.modelName = modelName;
  }

  protected async stream(payloadData: any, onChunk: (text: string) => void, signal?: AbortSignal): Promise<LlmResult> {
    const { system, messages } = payloadData;
    // ブラウザから直接叩く。プロキシは挟まない（この OS はブラウザ単独で動くことを目指しているため）。
    // 中継（運営の鍵）を使うときだけ、経路を中継の /v1/messages に替える（本文の形式は同じ）。
    const url = this.relay ? this.relayUrl('/v1/messages') : 'https://api.anthropic.com/v1/messages';

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (this.relay) {
      // 中継のときは、添付を中継の Files API の file_id で渡す（Renderer の _resolveAnthropicViaRelay）ので要る。
      // 利用者の鍵の経路は本文へ base64 で載せるので、送らない。
      headers['anthropic-beta'] = 'files-api-2025-04-14';
      // 中継の CORS が許可するのは Authorization / Content-Type / anthropic-version / anthropic-beta の 4 つだけ
      // （functions/src/llmProxy.ts の corsHeaders）。他のヘッダを足すと preflight で弾かれ、ブラウザからは一切通らない。
      Object.assign(headers, await this.relayAuthHeaders());
    } else {
      headers['x-api-key'] = this.apiKey;
      // ブラウザから直接叩くことへの明示的な同意。**この名前でないと CORS が開かない。**
      // 名前が違うと Anthropic は access-control-allow-origin を返さず、
      // ブラウザは応答を見る前に fetch を落とす（TypeError: NetworkError）。
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    }

    const ANTHROPIC_ALLOWED_STRUCTURE = {
      temperature: null,
      max_tokens: null,
      top_k: null,
      top_p: null,
      stop_sequences: null,
      thinking: {
        type: null,
        budget_tokens: null,
        display: null,
      },
      output_config: {
        effort: null,
        format: null,
      },
    };

    const payload: any = {
      model: this.modelName,
      max_tokens: this.config.max_tokens ?? this.config.maxOutputTokens ?? 8192,
      cache_control: { type: 'ephemeral' },
      system: system,
      messages: messages,
      stream: true,
    };

    // temperature / top_p / top_k は、設定（llm.json）に書いて在るときだけ送る（下の filteredConfig が写す）。既定の 1.0 は付けない。
    // Claude Opus 5.6・Sonnet 5.6 は、サンプリングの引数が在ると 400 を返し得る（2026-12 の移行の手引き）。API の既定は 1.0 なので、付けなくても同じ。

    const filteredConfig = filterNestedObject(this.config, ANTHROPIC_ALLOWED_STRUCTURE);
    Object.assign(payload, filteredConfig);

    // 思考モード (thinking / output_config) 有効時は 400 エラー回避のためサンプリングパラメータを自動削除
    if (payload.thinking || payload.output_config) {
      delete payload.temperature;
      delete payload.top_p;
      delete payload.top_k;
    }

    const response = await this.postForStream(url, headers, payload, signal);

    await this.checkError(response, 'Anthropic');

    const reader = response.body!.getReader();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let cacheWriteTokens = 0;
    // usage を 1 つも受け取らなかった生成を「0 トークン」として返さない（推測しない）
    let sawUsage = false;
    let stopReason: string | null = null;

    try {
      let eventType: string | null = null;

      for await (const line of this.readSSELines(reader, signal)) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;

        if (trimmedLine.startsWith('event: ')) {
          eventType = trimmedLine.substring(7);
          continue;
        }

        if (trimmedLine.startsWith('data: ')) {
          const dataStr = trimmedLine.substring(6);

          // parse だけを try で包む。ここを広く取ると、下の throw を自分の catch が
          // 握り潰して「警告を出して続行」になる（＝エラーが無かったことにされる）。
          let data: any;
          try {
            data = JSON.parse(dataStr);
          } catch (e) {
            console.warn('[AnthropicAdapter] Stream Parse Warning:', e);
            continue;
          }

          // ★ Anthropic のトークン消費量抽出
          if (eventType === 'message_start' && data.message?.usage) {
            const standardInput = data.message.usage.input_tokens || 0;
            const cached = data.message.usage.cache_read_input_tokens || 0;
            const cacheWrite = data.message.usage.cache_creation_input_tokens || 0;
            sawUsage = true;
            inputTokens = standardInput;
            cachedTokens = cached;
            cacheWriteTokens = cacheWrite;
          } else if (eventType === 'message_delta') {
            if (data.usage) {
              sawUsage = true;
              outputTokens = data.usage.output_tokens || 0;
            }
            const reason = data.delta?.stop_reason;
            if (typeof reason === 'string' && reason) stopReason = reason;
          } else if (eventType === 'content_block_delta') {
            if (data.delta && data.delta.type === 'text_delta') {
              this.markContentStarted();
              onChunk(data.delta.text);
            }
          } else if (eventType === 'error') {
            // 途中で流れてくるエラー（overloaded_error など）。拾わないと、
            // 本文が 1 文字も来ないまま「正常に終わった」ように見える。
            throw new Error(`Anthropic API Error (stream): ${data.error?.message || dataStr}`);
          } else if (eventType === 'message_stop') {
            break;
          }
        }
      }

      return {
        provider: 'anthropic',
        model: this.modelName,
        usage: sawUsage
          ? {
              input: inputTokens,
              cached: cachedTokens,
              cacheWrite: cacheWriteTokens,
              output: outputTokens,
              total: inputTokens + cachedTokens + cacheWriteTokens + outputTokens,
            }
          : null,
        stopReason,
      };
    } finally {
      reader.releaseLock();
    }
  }
}

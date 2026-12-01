/**
 * src/core/cognitive/adapters/GeminiAdapter.ts
 * Itera OS v2: Google Gemini API Adapter
 */

import {
  BaseLLMAdapter,
  filterNestedObject,
  type LlmCallOrigin,
  type LlmConfig,
  type LlmResult,
  type RelayTransport,
} from './BaseAdapter';
import { addYieldStop, yieldRestoration } from './GeminiYieldStop';
import type { SystemLogger } from '../../state/SystemLogger';

export class GeminiAdapter extends BaseLLMAdapter {
  private apiKey: string;
  private modelName: string;
  private baseUrl = 'https://generativelanguage.googleapis.com/v1beta/models';

  constructor(
    apiKey: string,
    modelName: string = 'gemini-3.8-flash',
    config: LlmConfig = {},
    logger: SystemLogger | null = null,
    relay: RelayTransport | null = null,
  ) {
    super(config, logger, relay);
    this.apiKey = apiKey;
    this.modelName = modelName;
  }

  protected async stream(
    messages: any,
    onChunk: (text: string) => void,
    signal?: AbortSignal,
    origin?: LlmCallOrigin,
  ): Promise<LlmResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let url: string;
    if (this.relay) {
      // 中継では鍵を送らない（中継が運営の鍵を付け直す）。Gemini はモデル名（別名）が URL に載る。
      // 経路は functions/src/llmRelay.ts の GOOGLE_PATH_RE と対。
      url = this.relayUrl(`/v1beta/models/${encodeURIComponent(this.modelName)}:streamGenerateContent?alt=sse`);
      Object.assign(headers, await this.relayAuthHeaders());
    } else {
      if (!this.apiKey) throw new Error('API Key is missing.');
      url = `${this.baseUrl}/${this.modelName}:streamGenerateContent?alt=sse&key=${this.apiKey}`;
    }

    // Gemini に送ってよい generationConfig の鍵。
    // 2026-10-07 の Google の告知（[Action Required] Update thinking_budget and sampling parameters）:
    //   - temperature / topP / topK は 3.6 Flash 以降、既定に固定されて効いていない。次のモデルからは付いているとエラー
    //   - thinkingBudget は次のモデルから 400 INVALID_ARGUMENT（thinkingLevel に置き換え）
    // 設定（llm.json・各アプリの generationConfig）にあっても送らない。思考の深さは thinkingLevel だけ。
    const GEMINI_ALLOWED_STRUCTURE = {
      maxOutputTokens: null,
      stopSequences: null,
      responseMimeType: null,
      responseSchema: null,
      candidateCount: null,
      thinkingConfig: {
        thinkingLevel: null,
        includeThoughts: null,
      },
    };

    const userGenConfig =
      typeof this.config.generationConfig === 'object' && this.config.generationConfig !== null
        ? this.config.generationConfig
        : {};

    const combinedInput = {
      ...this.config,
      ...userGenConfig,
    };

    const generationConfig = filterNestedObject(combinedInput, GEMINI_ALLOWED_STRUCTURE);

    if (generationConfig.maxOutputTokens === undefined) generationConfig.maxOutputTokens = 65536;

    // 行頭の `<yield` で止める（エンジンのターンだけ。GeminiYieldStop.ts の説明）。
    // 設定の停止文字列が上限まで埋まっていたら足さず、戻すこともしない。
    let yieldStop = false;
    if (origin?.engineTurn) {
      const added = addYieldStop(generationConfig.stopSequences);
      if (added.stops) generationConfig.stopSequences = added.stops;
      yieldStop = added.on;
    }
    let written = '';

    const payload = {
      contents: messages,
      generationConfig: generationConfig,
    };

    const response = await this.postForStream(url, headers, payload, signal);

    await this.checkError(response, 'Gemini');

    const reader = response.body!.getReader();
    let finalUsageMetadata: any = null;
    let stopReason: string | null = null;

    try {
      for await (const line of this.readSSELines(reader, signal)) {
        const trimmedLine = line.trim();
        if (!trimmedLine || !trimmedLine.startsWith('data: ')) continue;

        const dataStr = trimmedLine.substring(6);

        try {
          const data = JSON.parse(dataStr);

          const parts = data.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part.text) {
                this.markContentStarted();
                onChunk(part.text);
                if (yieldStop) written += part.text;
              }
            }
          }

          if (data.usageMetadata) {
            finalUsageMetadata = data.usageMetadata;
          }
          const finishReason = data.candidates?.[0]?.finishReason;
          if (typeof finishReason === 'string' && finishReason) stopReason = finishReason;
        } catch (e) {
          console.warn('[GeminiAdapter] Stream JSON parse warning:', e);
        }
      }

      // 停止文字列で削られた分を戻す。終端タグの在るターン（自然に終わった）と、ほかの理由で止まったターンには足さない
      const restored = yieldStop && stopReason === 'STOP' ? yieldRestoration(written) : null;
      if (restored) onChunk(restored);

      const result: LlmResult = { provider: 'google', model: this.modelName, usage: null, stopReason };
      if (finalUsageMetadata) {
        const cached = finalUsageMetadata.cachedContentTokenCount || 0;
        const promptTotal = finalUsageMetadata.promptTokenCount || 0;
        const input = Math.max(0, promptTotal - cached);
        // candidatesTokenCount には思考が入らない（thoughtsTokenCount に別に来る）。Google は思考も出力の単価で請求するので、
        // 両方を出力として数える（T-0984。中継の側は T-0939）
        const output = (finalUsageMetadata.candidatesTokenCount || 0) + (finalUsageMetadata.thoughtsTokenCount || 0);

        result.usage = {
          input: input,
          cached: cached,
          // Gemini はキャッシュへの書き込みを別に報告しない
          cacheWrite: 0,
          output: output,
          total: finalUsageMetadata.totalTokenCount || promptTotal + output,
        };
      }
      return result;
    } finally {
      reader.releaseLock();
    }
  }
}

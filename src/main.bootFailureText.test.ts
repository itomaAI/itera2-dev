import { describe, it, expect } from 'vitest';
import mainSource from './main.ts?raw';

/**
 * src/main.bootFailureText.test.ts
 * 起動の画面（起動の失敗・別のタブが動いているときの待機）は、どれも動作の失敗の文を i18n から渡す（T-1439。ミャク楽と同じ）。
 * 渡さないと BootFailure の既定の英文（`[label] failed: reason`）に落ち、UI の言語に追随しない。
 *
 * main.ts は読み込んだだけで起動が走る（DOMContentLoaded）ので、ここでは本文を文字として読み、
 * renderBootFailure の呼び出しごとに、actions より前に failedText: が在るかを見る。
 */

/** `renderBootFailure(` から、その呼び出しの `actions:` までの切れ端（import の行は `(` が続かないので入らない） */
function callHeads(src: string): string[] {
  return src
    .split('renderBootFailure(')
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf('actions:')));
}

describe('main.ts: 起動の画面の失敗の文', () => {
  it('renderBootFailure の呼び出しは 2 か所（起動の失敗・待機）', () => {
    expect(callHeads(mainSource)).toHaveLength(2);
  });

  it('どの呼び出しも failedText を boot.action.failed から渡す', () => {
    for (const head of callHeads(mainSource)) {
      expect(head).toContain("failedText: (label, reason) => t('boot.action.failed', { label, reason })");
    }
  });
});

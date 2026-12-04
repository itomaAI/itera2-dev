/**
 * tests/guest/loomCarried.test.ts
 * Loom: 子から運ばれてきた本文の置き場（`## 報告`。記法 v0.5 §2「報告」・T-1379）。
 *
 * プロジェクトの `## 履歴` には出来事の 1 行だけを書き、運ばれてきた本文（レポート・成果物・総括）は札の末尾の `## 報告` に
 * 逐語で入れる。ここで確かめるのは、
 *   1. 核の `appendCarried` が、出来事の行と本文を決めた場所に置くこと
 *   2. 運んだ証拠・未送の総括・最後の日時の判定（どれも履歴を見る）が、置き場を分ける前と同じ値になること
 *   3. v0.4 までの形の札（運ばれてきた本文が履歴の中に在る）に運んでも、古い分に触れないこと
 *   4. デーモンの運ぶ処理 2 つ（done・転記）が、この関数を通ること
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../vfs_root');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadCore(): any {
  const src = readFileSync(resolve(ROOT, 'system/lib/loom_core.js'), 'utf-8');
  const mod: { exports: unknown } = { exports: {} };
  const win: Record<string, unknown> = {};
  new Function('module', 'window', src)(mod, win);
  if (!win.LoomCore) throw new Error('loom_core.js を評価しても window.LoomCore が立たなかった');
  return win.LoomCore;
}
const C = loadCore();

const project = (history: string[], tail: string[] = []) =>
  [
    '## 意図',
    '',
    '意図の文',
    '',
    '## 文脈',
    '',
    '## 履歴',
    '',
    ...history,
    '',
    '## 成果物',
    '',
    '- own.md',
    ...tail,
  ].join('\n');
const REPORT = '### レポート 2026-12-04 02:15（T-0128）\n**決定**\n- 子の決定\n\n**成果物**\n- sub.md';
const DONE = '- 2026-12-04 10:17 完了: T-0128「題」 ／ 成果物あり';
const meta = { id: 'P-0001', kind: 'project' };

describe('loom_core: 運ばれてきた本文の置き場（## 報告）', () => {
  it('出来事の 1 行は履歴の末尾へ、本文は札の末尾の ## 報告 へ逐語で入る', () => {
    const before = project(['- 2026-12-04 01:40 起票: T-0128「題」']);
    const after = C.appendCarried(before, '履歴', DONE, [REPORT]);
    expect(C.sectionNames(after)).toEqual(['意図', '文脈', '履歴', '成果物', '報告']);
    expect(C.sectionText(after, '履歴')).toBe(`- 2026-12-04 01:40 起票: T-0128「題」\n${DONE}`);
    expect(C.sectionText(after, '成果物')).toBe('- own.md');
    expect(C.sectionText(after, '報告')).toBe(REPORT);
    expect(after.endsWith('- sub.md\n')).toBe(true);
  });

  it('2 つ目からは ## 報告 の後ろに、空行 1 つを挟んで積む。履歴の行は ## 成果物 の前に入る', () => {
    const one = C.appendCarried(project([]), '履歴', DONE, [REPORT]);
    const recap = '### 総括 2026-12-03 21:00（P-0007）\n**決定**\n- 枝の決定';
    const two = C.appendCarried(
      one,
      '履歴',
      '- 2026-12-04 11:00 転記: P-0007「枝」より（2026-12-03 21:00 以降の総括 1 件）',
      [recap],
    );
    expect(C.sectionText(two, '報告')).toBe(`${REPORT}\n\n${recap}`);
    const lines = two.split('\n');
    expect(lines.indexOf('- 2026-12-04 11:00 転記: P-0007「枝」より（2026-12-03 21:00 以降の総括 1 件）')).toBeLessThan(
      lines.indexOf('## 成果物'),
    );
    expect(C.carriedHeads(two).map((h: { kind: string; from: string }) => `${h.kind} ${h.from}`)).toEqual([
      'レポート T-0128',
      '総括 P-0007',
    ]);
  });

  it('塊が無ければ、出来事の行だけを書く（## 報告 を作らない）', () => {
    const after = C.appendCarried(project([]), '履歴', '- 2026-12-04 10:17 完了: T-0128「題」', []);
    expect(C.sectionNames(after)).toEqual(['意図', '文脈', '履歴', '成果物']);
    expect(C.derive({ meta, body: after }).completed).toEqual(['T-0128']);
  });

  it('判定は置き場を分ける前と同じ（運んだ証拠・未送の総括・自分の総括の数・最後の日時）', () => {
    const own = ['### 総括 2026-12-04 09:00', '**決定**', '- 自分の決定'];
    const push = '- 2026-12-04 11:00 転記: P-0007「枝」より（2026-12-03 21:00 以降の総括 1 件）';
    const recap = '### 総括 2026-12-03 21:00（P-0007）\n**決定**\n- 枝の決定';
    const base = project(['- 2026-12-04 01:40 起票: T-0128「題」', ...own]);
    // v0.4 までの形: 全部を履歴に続けて書く
    const old = C.appendToSection(
      C.appendToSection(base, '履歴', `${DONE}\n\n${REPORT}`),
      '履歴',
      `${push}\n\n${recap}`,
    );
    // v0.5 の形
    const cur = C.appendCarried(C.appendCarried(base, '履歴', DONE, [REPORT]), '履歴', push, [recap]);
    const pick = (body: string) => {
      const d = C.derive({ meta, body });
      return { completed: d.completed, pending: d.pending, ownRecaps: d.ownRecaps, lastLogAt: d.lastLogAt };
    };
    expect(pick(cur)).toEqual(pick(old));
    expect(pick(cur)).toEqual({ completed: ['T-0128'], pending: 1, ownRecaps: 1, lastLogAt: '2026-12-04 11:00' });
    // 空でない行の集まりは、見出しの 1 行（## 報告）だけが違う
    const bag = (body: string) =>
      body
        .split('\n')
        .filter((l: string) => l.trim())
        .sort();
    expect(bag(cur)).toEqual(bag(old + '\n## 報告'));
  });

  it('v0.4 までの形の札に運んでも、履歴の中の古い本文には触れない', () => {
    const oldCard = project([
      '- 2026-08-02 10:00 完了: T-0900「昔」 ／ 成果物あり',
      '',
      '### レポート 2026-08-02 09:00（T-0900）',
      '**決定**',
      '- 昔の決定',
    ]);
    const after = C.appendCarried(oldCard, '履歴', DONE, [REPORT]);
    expect(C.sectionText(after, '履歴')).toBe(`${C.sectionText(oldCard, '履歴')}\n${DONE}`);
    expect(C.carriedHeads(after).map((h: { from: string }) => h.from)).toEqual(['T-0128']);
    expect(C.derive({ meta, body: after }).completed).toEqual(['T-0900', 'T-0128']);
  });

  it('報告の見出し: 出どころ（id）の付いた見出しだけを拾う。種類は レポート・成果物・総括', () => {
    const body = project(
      [],
      [
        '',
        '## 報告',
        '',
        '### レポート 2026-12-04 02:15（T-0128）',
        '- a',
        '',
        '### 成果物 2026-12-04 03:00（T-0129）',
        '- out.md',
        '',
        '### 総括 2026-12-03 21:00 (P-0007)',
        '- b',
        '',
        '### 出どころの無い見出し',
        '#### 総括 2026-12-03 21:00（P-0008）',
      ],
    );
    const hs = C.carriedHeads(body);
    expect(hs.map((h: { kind: string; at: string; from: string }) => [h.kind, h.at, h.from])).toEqual([
      ['レポート', '2026-12-04 02:15', 'T-0128'],
      ['成果物', '2026-12-04 03:00', 'T-0129'],
      ['総括', '2026-12-03 21:00', 'P-0007'],
    ]);
    expect(body.split('\n')[hs[0].line]).toBe('### レポート 2026-12-04 02:15（T-0128）');
    expect(C.carriedHeads(project([]))).toEqual([]);
  });

  it('節の範囲: front matter つきの全文で、節ごとの行を返す', () => {
    const raw = C.serializeNode({ id: 'P-0001', kind: 'project', title: 't', status: 'live' }, project([DONE]));
    const lines = raw.replace(/\n+$/, '').split('\n');
    const spans = C.sectionSpans(lines.join('\n'));
    expect(spans.map((s: { name: string }) => s.name)).toEqual(['意図', '文脈', '履歴', '成果物']);
    for (const s of spans) expect(lines[s.start]).toBe(`## ${s.name}`);
    expect(spans[2].end).toBe(spans[3].start);
    expect(spans[3].end).toBe(lines.length);
  });
});

describe('Loom デーモン: 運ぶ処理は核の appendCarried を通る', () => {
  const daemon = readFileSync(resolve(ROOT, 'system/services/loom.html'), 'utf-8');

  it('done と 転記 が、親のプロジェクトの札を appendCarried で 1 回で書く', () => {
    expect(daemon.split("C.appendCarried(f.body, '履歴', line, blocks)").length - 1).toBe(2);
  });

  it('道具（loom_append）は ## 報告 への追記を断る', () => {
    expect(daemon).toContain('if (sec === C.CARRIED_SECTION) {');
  });
});

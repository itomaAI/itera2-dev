// @vitest-environment jsdom
import { beforeEach, describe, it, expect } from 'vitest';
import { i18n } from '../../i18n/i18n';
import {
  NodeLineNotifier,
  compactCount,
  byteLevel,
  crossingMessage,
  nodeLevel,
  readNodes,
  renderStorage,
  storageView,
  worseLevel,
} from './storageIndicator';

// 全体の辞書の初期値は配布物ごとに違う（ミャク楽は ja）。ここでは英語に揃えて見る
beforeEach(() => {
  i18n.set('en', {});
});

/**
 * src/shell/core/storageIndicator.test.ts
 * 容量の帯と、ノードの数の線を越えた知らせ（T-0830）
 *
 * 押さえること:
 *  1. 段はバイトと数の悪いほう
 *  2. 数が警告より下なら、文字と幅は従来のまま（バイトだけ）。警告以上で数を文字に出す。ツールチップは常に両方
 *  3. 知らせは、線を下から越えたときだけ 1 回。同じ線では繰り返さない。起動で既に越えていた線は知らせない
 *  4. nodes が無い・壊れているときも投げない（数の部分を出さないだけ）
 */
const MB = 1024 * 1024;
const usage = (usedMb: number, nodes?: unknown) => ({
  used: usedMb * MB,
  max: 4096 * MB,
  reserved: 50 * MB,
  percent: (usedMb / 4096) * 100,
  isFull: false,
  nodes,
});

describe('段', () => {
  it('バイトの段は従来どおり（80% 超で warn・95% 超で error）', () => {
    expect(byteLevel(80)).toBe('ok');
    expect(byteLevel(80.1)).toBe('warn');
    expect(byteLevel(95.1)).toBe('error');
    expect(byteLevel(NaN)).toBe('ok');
  });
  it('数の段（warn 以上で warn・max 以上で error）', () => {
    expect(nodeLevel({ used: 99_999, warn: 100_000, max: 200_000 })).toBe('ok');
    expect(nodeLevel({ used: 100_000, warn: 100_000, max: 200_000 })).toBe('warn');
    expect(nodeLevel({ used: 200_000, warn: 100_000, max: 200_000 })).toBe('error');
    expect(nodeLevel(null)).toBe('ok');
  });
  it('悪いほうを採る', () => {
    expect(worseLevel('ok', 'warn')).toBe('warn');
    expect(worseLevel('error', 'warn')).toBe('error');
    // バイトは ok・数は error
    expect(storageView(usage(10, { used: 200_000, warn: 100_000, max: 200_000 })).level).toBe('error');
    // バイトは error・数は ok
    expect(storageView(usage(4000, { used: 10, warn: 100_000, max: 200_000 })).level).toBe('error');
    // バイトは warn・数は ok
    expect(storageView(usage(3500, { used: 10, warn: 100_000, max: 200_000 })).level).toBe('warn');
  });
});

describe('文字・幅・ツールチップ', () => {
  it('警告より下は従来の表示のまま（バイトだけ・幅はバイトの割合）', () => {
    const v = storageView(usage(1024, { used: 99_999, warn: 100_000, max: 200_000 }));
    expect(v.text).toBe('1024.0 / 4096.0 MB');
    expect(v.barPercent).toBe(25);
    expect(v.showNodes).toBe(false);
    expect(v.tooltip).toContain('99,999');
    expect(v.tooltip).toContain('200,000');
    expect(v.tooltip).toContain('1024.0');
  });
  it('警告以上で数も文字に出し、幅は大きいほう', () => {
    const v = storageView(usage(1024, { used: 150_000, warn: 100_000, max: 200_000 }));
    expect(v.text).toBe('1024.0 / 4096 MB · 150k / 200k files');
    expect(v.barPercent).toBe(75);
    expect(v.level).toBe('warn');
  });
  it('帯の数は短く（正確な数はツールチップ）。最も長い形でも 1 行に収まる長さ', () => {
    expect(compactCount(9_999)).toBe('9,999');
    expect(compactCount(100_000)).toBe('100k');
    expect(compactCount(150_234)).toBe('150.2k');
    expect(compactCount(1_250_000)).toBe('1.25M');
    expect(compactCount(5_000_000)).toBe('5M');
    const v = storageView({ ...usage(4095.9, { used: 199_950, warn: 100_000, max: 200_000 }) });
    expect(v.text).toBe('4095.9 / 4096 MB · 199.9k / 200k files');
    expect(v.text.length).toBeLessThanOrEqual(38);
    expect(v.tooltip).toContain('199,950');
  });
  it('nodes が無い・壊れているときは従来の表示で、投げない', () => {
    const broken: unknown[] = [
      undefined,
      null,
      'x',
      { used: 'a', warn: 1, max: 2 },
      { used: 1, warn: 1, max: 0 },
      { used: -1, warn: 1, max: 2 },
      { used: NaN, warn: 1, max: 2 },
      [],
    ];
    for (const nodes of broken) {
      const v = storageView(usage(1024, nodes));
      expect(v.text).toBe('1024.0 / 4096.0 MB');
      expect(v.showNodes).toBe(false);
      expect(readNodes(usage(1024, nodes))).toBeNull();
    }
    const evil = {
      get nodes(): unknown {
        throw new Error('boom');
      },
    };
    expect(readNodes(evil)).toBeNull();
    expect(() => storageView(undefined)).not.toThrow();
    expect(() => storageView(null)).not.toThrow();
    expect(() => storageView(evil)).not.toThrow();
  });
  it('renderStorage は class と title を付け替える', () => {
    const bar = document.createElement('div');
    const text = document.createElement('span');
    renderStorage(bar, text, storageView(usage(10, { used: 200_000, warn: 100_000, max: 200_000 })));
    expect(bar.classList.contains('bg-error')).toBe(true);
    expect(text.classList.contains('text-error')).toBe(true);
    expect(text.title).toContain('200,000');
    renderStorage(bar, text, storageView(usage(10, { used: 150_000, warn: 100_000, max: 200_000 })));
    expect(bar.classList.contains('bg-error')).toBe(false);
    expect(bar.classList.contains('bg-warning')).toBe(true);
    renderStorage(bar, text, storageView(usage(10, { used: 1, warn: 100_000, max: 200_000 })));
    expect(bar.classList.contains('bg-primary')).toBe(true);
    expect(bar.style.width).toBe(`${(10 / 4096) * 100}%`);
  });
});

describe('線を越えたときの知らせ', () => {
  const at = (used: number, warn = 100, max = 200) => ({ used, warn, max });
  it('下から越えたときだけ、線ごとに 1 回', () => {
    const n = new NodeLineNotifier();
    n.observe(at(50));
    n.arm();
    expect(n.observe(at(99))).toBeNull();
    expect(n.observe(at(100))).toEqual({ line: 'warn', used: 100, max: 200 });
    expect(n.observe(at(101))).toBeNull();
    expect(n.observe(at(99))).toBeNull();
    expect(n.observe(at(100))).toBeNull(); // 同じ線では繰り返さない
    expect(n.observe(at(200))).toEqual({ line: 'max', used: 200, max: 200 });
    expect(n.observe(at(200))).toBeNull();
    expect(n.observe(at(150))).toBeNull();
    expect(n.observe(at(200))).toBeNull();
  });
  it('2 本を一度に越えたら、断る線の知らせ 1 回だけ', () => {
    const n = new NodeLineNotifier();
    n.arm();
    expect(n.observe(at(10))).toBeNull();
    expect(n.observe(at(250))).toEqual({ line: 'max', used: 250, max: 200 });
    expect(n.observe(at(150))).toBeNull();
    expect(n.observe(at(250))).toBeNull();
  });
  it('起動で既に越えていた線は知らせない（arm の前に見た分）', () => {
    const n = new NodeLineNotifier();
    expect(n.observe(at(250))).toBeNull();
    n.arm();
    expect(n.observe(at(251))).toBeNull();
    expect(n.observe(at(150))).toBeNull();
    expect(n.observe(at(250))).toBeNull();
  });
  it('起動で警告だけ越えていたなら、後で断る線を越えたときは知らせる', () => {
    const n = new NodeLineNotifier();
    n.observe(at(150));
    n.arm();
    expect(n.observe(at(160))).toBeNull();
    expect(n.observe(at(200))?.line).toBe('max');
  });
  it('arm の前は、越えても知らせない', () => {
    const n = new NodeLineNotifier();
    expect(n.observe(at(10))).toBeNull();
    expect(n.observe(at(150))).toBeNull();
  });
  it('線（設定）が変わり、新しい線の値を越えたら知らせる', () => {
    const n = new NodeLineNotifier();
    n.arm();
    expect(n.observe(at(150))?.line).toBe('warn');
    expect(n.observe(at(150, 140, 300))?.line).toBe('warn');
  });
  it('nodes が無いときは何もしない', () => {
    const n = new NodeLineNotifier();
    n.arm();
    expect(n.observe(null)).toBeNull();
  });
  it('文は短く・事実だけ（数を書く）', () => {
    expect(crossingMessage({ line: 'warn', used: 100_000, max: 200_000 })).toBe(
      'Files and folders: 100,000 of 200,000.',
    );
    expect(crossingMessage({ line: 'max', used: 200_000, max: 200_000 })).toBe(
      'Files and folders: 200,000 of 200,000. New files and folders cannot be created.',
    );
  });
});

/**
 * src/core/vfs/listFilterName.test.ts
 * list の name の模様（listFilter.namePattern。T-1389）の照合
 *
 * 守りたいこと:
 *   - 意味は前の作り（`^p0.*p1.*p2$` の正規表現・`isu`）と 1 つも変わらない: `*` だけが特別・名前の全体に当てる・
 *     大文字と小文字は Unicode の単純な畳み込み。乱数で作った模様と名前の組を、前の作りの写しと突き合わせる
 *   - ゲストから来た模様で、ホストが固まらない（`*` が多くても、名前が長くても、後戻りで膨らまない）
 *   - 部分が重なる所の境（頭と末尾・間と末尾が同じ字を取り合わない）
 */
import { describe, it, expect } from 'vitest';
import { namePattern } from './listFilter';

/** 前の作りの写し（比べるためだけ。ホストでは使わない） */
function oldNamePattern(glob: string): RegExp {
  const body = glob
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`, 'isu');
}

/** 決まった種から作る乱数（落ちたときに同じ組を作り直せるように） */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 正規表現の特別な字・大小・日本語・絵文字（サロゲート）・K（U+212A）と k・ſ（U+017F）と s・改行
const ALPHABET = [
  'a',
  'b',
  'A',
  'B',
  '.',
  '+',
  '?',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
  '^',
  '$',
  '\\',
  '-',
  'あ',
  'ア',
  '日',
  '😀',
  '🧵',
  'k',
  'K',
  '\u212A',
  's',
  'S',
  '\u017F',
  'é',
  'É',
  'ß',
  '\n',
];

describe('namePattern — 前の作り（正規表現）と同じ答え', () => {
  it('乱数の模様（* 0〜4 個・空の部分・続く *・頭や末尾の *）と名前（30 字まで）の 6000 組', () => {
    const r = rng(1389);
    const pick = () => ALPHABET[Math.floor(r() * ALPHABET.length)];
    const str = (max: number) => Array.from({ length: Math.floor(r() * (max + 1)) }, pick).join('');
    let hits = 0;
    const diffs: string[] = [];
    for (let i = 0; i < 6000; i++) {
      const stars = Math.floor(r() * 5);
      const parts = Array.from({ length: stars + 1 }, () => str(3));
      const glob = parts.join('*');
      if (glob === '') continue;
      // 半分は模様から作る（* を埋めて、ときどき大小を変える）。当たる組を十分に含めるため
      let name: string;
      if (r() < 0.5) {
        name = parts.map((p, j) => (j === 0 ? '' : str(4)) + p).join('');
        if (r() < 0.3) name = r() < 0.5 ? name.toUpperCase() : name.toLowerCase();
        if (r() < 0.2 && name.length > 0) name = name.slice(0, -1) + pick();
      } else {
        name = str(30);
      }
      if ([...name].length > 30) name = [...name].slice(0, 30).join('');
      const want = oldNamePattern(glob).test(name);
      const got = namePattern(glob).test(name);
      if (want) hits++;
      if (want !== got) diffs.push(`${JSON.stringify(glob)} ${JSON.stringify(name)} old=${want} new=${got}`);
    }
    expect(diffs.slice(0, 10)).toEqual([]);
    expect(hits).toBeGreaterThan(1000); // 当たる組が十分にある（どちらも false ばかりの比べになっていない）
  });

  it('畳み込みの例: K（U+212A）と k・ſ と s・é と É は当たり、ß と SS は当たらない（前と同じ）', () => {
    const cases: Array<[string, string]> = [
      ['*k.md', 'a\u212A.md'],
      ['\u212A*', 'kx'],
      ['*s', 'a\u017F'],
      ['\u017F*', 'S.txt'],
      ['é*', 'É.md'],
      ['*ß', 'aSS'],
      ['*.MD', 'x.md'],
      ['😀*🧵', '😀あ🧵'],
      ['*😀', '😀'],
      ['a.md', 'a.md\n'],
      ['*.md', 'a.md\n'],
      ['*', '\n'],
    ];
    for (const [g, n] of cases)
      expect(namePattern(g).test(n), `${g} / ${JSON.stringify(n)}`).toBe(oldNamePattern(g).test(n));
  });
});

describe('namePattern — 部分の重なりの境', () => {
  it.each([
    ['ab*ba', 'aba', false],
    ['ab*ba', 'abba', true],
    ['ab*ba', 'abxba', true],
    ['a*a', 'a', false],
    ['a*a', 'aa', true],
    ['*a*a*', 'a', false],
    ['*a*a*', 'aa', true],
    ['abc*', 'xabc', false],
    ['*abc', 'abcx', false],
    ['a*b*c', 'acb', false],
    ['a*b*c', 'abbbc', true],
    ['*ab*ab*', 'aab', false],
    ['*ab*ab*', 'abab', true],
    ['x*ab*b', 'xab', false],
    ['x*ab*b', 'xabb', true],
    ['*', '', true],
    ['**', 'a', true],
    ['a**b', 'ab', true],
  ] as Array<[string, string, boolean]>)('%s / %s → %s', (g, n, want) => {
    expect(namePattern(g).test(n)).toBe(want);
    expect(oldNamePattern(g).test(n)).toBe(want); // 前の作りの意味と同じであることの確かめ
  });
});

describe('namePattern — 膨らまない（ゲストから来る模様でホストが固まらない）', () => {
  // 時間の数字は書かない（前の作りでは * 5 つ・200 字で 20 秒を超えた。ここは vitest の時間切れに任せる）
  const glob20 = '*' + 'a*'.repeat(19) + 'b';
  it('* が 20 個の模様と 5,000 字の名前（当たらない）', () => {
    expect(namePattern(glob20).test('a'.repeat(5000) + '.md')).toBe(false);
  });
  it('* が 20 個の模様と 5,000 字の名前（当たる）', () => {
    expect(namePattern(glob20).test('a'.repeat(5000) + 'b')).toBe(true);
  });
  it('間の部分が長く、名前の中に何度も途中まで出る（当たらない・当たる）', () => {
    const g = '*' + 'ab*'.repeat(20) + 'c';
    expect(namePattern(g).test('ab'.repeat(2500))).toBe(false);
    expect(namePattern(g).test('ab'.repeat(2500) + 'c')).toBe(true);
  });
});

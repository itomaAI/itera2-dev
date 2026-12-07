/**
 * src/core/vfs/VfsServiceListFilter.test.ts
 * 列挙の絞り込み（T-1389 の B）: name・exclude・orderBy・limit
 *
 *   name     … ファイル名の模様（* だけが特別・大小を区別しない）。当たるファイルだけ（フォルダは返らないが中は歩く）
 *   exclude  … 歩かない部分木（そのパス自身とその下）。無いパスでもよい。根がその中なら何も返らない
 *   orderBy  … 'path'（既定）／'updatedAt'（新しい順・同じ時刻はパスの順）
 *   limit    … 並べた後の先頭 n 件。「全部を並べて先頭 n 件」と同じ
 *   悪い値   … EINVAL（黙って無視しない）
 *   どれも recursive・detail の有無に係わらず同じ意味。指定が無ければ今までと同じ（VfsServiceList.test.ts）
 */

import { describe, it, expect } from 'vitest';
import { buildVfs, type Spec } from './listTestKit';
import { TopN, namePattern } from './listFilter';
import { SYSTEM_PRINCIPAL, USER_PRINCIPAL, type VfsStat } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const at = (t: number) => ({ meta: { updatedAt: t } });

const TREE: Record<string, Spec> = {
  'data/a.md': at(10),
  'data/B.MD': at(50),
  'data/c.txt': at(40),
  'data/run.json': at(5),
  'data/x.md.bak': at(60),
  'data/md': { kind: 'directory' },
  'data/md/inner.md': at(30),
  'data/notes/n1.md': at(20),
  'data/notes/n2.md': at(20),
  'data/notes/deep/n3.md': at(70),
  'data/notes/deep/run.json': at(80),
  'data/loom/T-1.md': at(90),
  'data/loom/sub/T-2.md': at(95),
  'data/.git/HEAD.md': at(99),
  'data/hidden.md': { hidden: true, meta: { updatedAt: 100 } },
  'data/locked': { kind: 'directory', closed: true },
  'data/locked/secret.md': at(98),
  'data/closed.md': { closed: true, meta: { updatedAt: 97 } },
  'data/a?b.md': at(1),
  'data/a[1].md': at(2),
  'data/axyzb.md': at(3),
};

const vfs = () => buildVfs(TREE).vfs;
const list = (opts: any, principal = USER_PRINCIPAL) =>
  vfs().listFiles(principal, { path: 'data', ...opts }) as string[];
const byLocale = (xs: string[]) => [...xs].sort((a, b) => a.localeCompare(b));

describe('name', () => {
  it("'*.md' … 名前が当たるファイルだけ（大小を区別しない・フォルダは返らないが中は歩く）", () => {
    expect(list({ recursive: true, name: '*.md' })).toEqual(
      byLocale([
        'data/a.md',
        'data/B.MD',
        'data/md/inner.md',
        'data/notes/n1.md',
        'data/notes/n2.md',
        'data/notes/deep/n3.md',
        'data/loom/T-1.md',
        'data/loom/sub/T-2.md',
        'data/.git/HEAD.md',
        'data/a?b.md',
        'data/a[1].md',
        'data/axyzb.md',
      ]),
    );
  });

  it('配列はどれかに当たれば。名前の全体に当てる（x.md.bak は *.md に当たらない）', () => {
    const r = list({ name: ['*.md', '*.TXT'] });
    expect(r).toContain('data/c.txt');
    expect(r).not.toContain('data/x.md.bak');
    expect(r).not.toContain('data/md');
    expect(list({ name: '*.bak' })).toEqual(['data/x.md.bak']);
  });

  it('* のほかは字のとおり（? [ ] . は特別でない）', () => {
    expect(list({ name: 'a?b.md' })).toEqual(['data/a?b.md']);
    expect(list({ name: 'a[1].md' })).toEqual(['data/a[1].md']);
    expect(list({ name: 'a*b.md' })).toEqual(byLocale(['data/a?b.md', 'data/axyzb.md']));
    expect(list({ name: 'a.md' })).toEqual(['data/a.md']);
    expect(list({ name: 'a.m' })).toEqual([]);
    expect(list({ name: '*' }).length).toBe(
      list({}).filter((p) => !['data/md', 'data/notes', 'data/loom', 'data/.git'].includes(p)).length,
    );
  });

  it("'run.json' … 決まった名前を、どの深さでも", () => {
    expect(list({ recursive: true, name: 'run.json' })).toEqual(['data/notes/deep/run.json', 'data/run.json']);
  });

  it('recursive なしは直下のファイルだけに掛かる', () => {
    expect(list({ name: '*.md' })).toEqual(
      byLocale(['data/a.md', 'data/B.MD', 'data/a?b.md', 'data/a[1].md', 'data/axyzb.md']),
    );
  });

  it('隠し・ignoreHidden・権限は今までどおり（当たっても返らない）', () => {
    const r = list({ recursive: true, name: '*.md' });
    expect(r).not.toContain('data/hidden.md');
    expect(r).not.toContain('data/locked/secret.md');
    expect(r).not.toContain('data/closed.md');
    expect(list({ recursive: true, name: '*.md', ignoreHidden: true })).not.toContain('data/.git/HEAD.md');
    expect(list({ recursive: true, name: 'secret.md' }, SYSTEM_PRINCIPAL)).toEqual(['data/locked/secret.md']);
  });

  it('模様: 大小は Unicode の単純な畳み込み', () => {
    expect(namePattern('*.md').test('X.Md')).toBe(true);
    expect(namePattern('é*').test('É.md')).toBe(true);
    expect(namePattern('*.md').test('a.md\n')).toBe(false);
  });
});

describe('exclude', () => {
  it('その部分木（自身とその下）を歩かない', () => {
    const r = list({ recursive: true, exclude: 'data/loom' });
    expect(r.some((p) => p === 'data/loom' || p.startsWith('data/loom/'))).toBe(false);
    expect(r).toEqual(list({ recursive: true }).filter((p) => p !== 'data/loom' && !p.startsWith('data/loom/')));
  });

  it('前方一致でなく部分木（data/notes は data/notes2 を除かない）・ファイルも除ける', () => {
    const { vfs: v } = buildVfs({ 'd/notes/a.md': {}, 'd/notes2/b.md': {}, 'd/f.md': {} });
    expect(v.listFiles(USER_PRINCIPAL, { path: 'd', recursive: true, exclude: ['d/notes', 'd/f.md'] })).toEqual([
      'd/notes2',
      'd/notes2/b.md',
    ]);
  });

  it('無いパスはエラーにしない。パスの書き方は正規化する', () => {
    expect(list({ recursive: true, exclude: ['nope/x', '/data/loom/'] })).toEqual(
      list({ recursive: true, exclude: 'data/loom' }),
    );
    expect(list({ recursive: true, exclude: 'data/notes/./deep/..' })).toEqual(
      list({ recursive: true, exclude: 'data/notes' }),
    );
  });

  it('根が除く部分木の中なら何も返らない', () => {
    const v = vfs();
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/loom', recursive: true, exclude: 'data/loom' })).toEqual([]);
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/loom/sub', exclude: 'data' })).toEqual([]);
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data', exclude: 'data/loom' }).length).toBeGreaterThan(0);
  });

  it('recursive なしは直下に掛かる', () => {
    expect(list({ exclude: 'data/loom' })).toEqual(list({}).filter((p) => p !== 'data/loom'));
  });
});

describe('orderBy', () => {
  it("'updatedAt' は新しい順、同じ時刻はパスの順", () => {
    const r = list({ recursive: true, name: '*.md', orderBy: 'updatedAt' });
    expect(r.slice(0, 4)).toEqual([
      'data/.git/HEAD.md',
      'data/loom/sub/T-2.md',
      'data/loom/T-1.md',
      'data/notes/deep/n3.md',
    ]);
    const i1 = r.indexOf('data/notes/n1.md');
    expect(r[i1 + 1]).toBe('data/notes/n2.md'); // どちらも 20
    expect(r[r.length - 1]).toBe('data/a?b.md'); // 1
  });

  it("'path' は今までの並び", () => {
    expect(list({ recursive: true, orderBy: 'path' })).toEqual(list({ recursive: true }));
  });

  it('フォルダも更新時刻で並ぶ（name なし）', () => {
    const v = vfs();
    const r = v.listFiles(USER_PRINCIPAL, { path: 'data', orderBy: 'updatedAt', detail: true }) as VfsStat[];
    for (let i = 1; i < r.length; i++) expect(r[i - 1].updatedAt).toBeGreaterThanOrEqual(r[i].updatedAt);
  });
});

describe('limit', () => {
  it('並べた後の先頭 n 件', () => {
    expect(list({ recursive: true, limit: 3 })).toEqual(list({ recursive: true }).slice(0, 3));
    expect(list({ recursive: true, orderBy: 'updatedAt', limit: 2 })).toEqual(
      list({ recursive: true, orderBy: 'updatedAt' }).slice(0, 2),
    );
  });

  it('件数より大きい limit は全部', () => {
    expect(list({ recursive: true, limit: 100000 })).toEqual(list({ recursive: true }));
  });

  it('TopN は「全部を安定に並べて先頭 n 件」と同じ（同じ順位を多く含む乱数の列で）', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 200; round++) {
      const len = Math.floor(rnd() * 400);
      const xs = Array.from({ length: len }, (_, i) => ({ k: Math.floor(rnd() * 20), i }));
      const cmp = (a: { k: number }, b: { k: number }) => a.k - b.k;
      for (const n of [1, 2, 7, 50, 256, 257, 1000]) {
        const top = new TopN(cmp, n);
        for (const x of xs) top.push(x);
        expect(top.result()).toEqual([...xs].sort(cmp).slice(0, n));
      }
    }
  });
});

describe('組み合わせ・detail・recursive', () => {
  /** 参照: 指定なしの全部から、JS で同じ条件を当てて安定に並べて切る */
  function reference(opts: {
    recursive?: boolean;
    name?: string[];
    exclude?: string[];
    orderBy?: string;
    limit?: number;
  }) {
    const all = vfs().listFiles(USER_PRINCIPAL, { path: 'data', recursive: opts.recursive, detail: true }) as VfsStat[];
    let xs = all;
    if (opts.exclude) xs = xs.filter((s) => !opts.exclude!.some((e) => s.path === e || s.path.startsWith(e + '/')));
    if (opts.name) xs = xs.filter((s) => s.kind === 'file' && opts.name!.some((g) => namePattern(g).test(s.name)));
    if (opts.orderBy === 'updatedAt') xs = [...xs].sort((a, b) => b.updatedAt - a.updatedAt);
    if (opts.limit) xs = xs.slice(0, opts.limit);
    return xs.map((s) => s.path);
  }

  const combos = [
    { recursive: true, name: ['*.md'], exclude: ['data/loom'], orderBy: 'updatedAt', limit: 6 },
    {
      recursive: true,
      name: ['*.md', 'run.json'],
      exclude: ['data/notes/deep', 'data/.git'],
      orderBy: 'path',
      limit: 4,
    },
    { recursive: false, name: ['*.md'], orderBy: 'updatedAt', limit: 2 },
    { recursive: true, exclude: ['data/md'], orderBy: 'updatedAt' },
    { recursive: true, name: ['*'], limit: 5 },
  ];

  for (const c of combos) {
    it(`${JSON.stringify(c)} … 参照と同じ・detail の有無で同じパス`, () => {
      const expected = reference(c);
      const plain = list(c);
      const detail = vfs().listFiles(USER_PRINCIPAL, { path: 'data', detail: true, ...(c as any) }) as VfsStat[];
      expect(plain).toEqual(expected);
      expect(detail.map((s) => s.path)).toEqual(expected);
      expect(Object.keys(detail[0]).length).toBe(13);
    });
  }

  it('listEntries も同じ絞り込み', () => {
    const v = vfs();
    const opts = {
      path: 'data',
      recursive: true,
      name: '*.md',
      exclude: 'data/loom',
      orderBy: 'updatedAt' as const,
      limit: 6,
    };
    expect(v.listEntries(USER_PRINCIPAL, opts).map((e) => e.path)).toEqual(v.listFiles(USER_PRINCIPAL, opts));
  });
});

describe('ファイルを指したとき', () => {
  it('名前が当たれば 1 件、当たらなければ 0 件。除く部分木の中なら 0 件', () => {
    const v = vfs();
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/a.md', name: '*.MD' })).toEqual(['data/a.md']);
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/a.md', name: '*.txt' })).toEqual([]);
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/a.md', exclude: 'data' })).toEqual([]);
    expect(v.listFiles(USER_PRINCIPAL, { path: 'data/a.md', limit: 1, orderBy: 'updatedAt', detail: true })).toEqual([
      v.stat(USER_PRINCIPAL, 'data/a.md'),
    ]);
  });
});

describe('悪い値は EINVAL', () => {
  const BAD: Array<[string, any]> = [
    ['name 数', { name: 1 }],
    ['name 空の文字列', { name: '' }],
    ['name 空の配列', { name: [] }],
    ['name 配列に空', { name: ['*.md', ''] }],
    ['name 配列に数', { name: ['*.md', 3] }],
    ['name null', { name: null }],
    ['exclude 空の文字列', { exclude: '' }],
    ['exclude 空の配列', { exclude: [] }],
    ['exclude オブジェクト', { exclude: { a: 1 } }],
    ['exclude 根', { exclude: '/' }],
    ['orderBy ほか', { orderBy: 'name' }],
    ['orderBy 空', { orderBy: '' }],
    ['orderBy null', { orderBy: null }],
    ['limit 0', { limit: 0 }],
    ['limit 負', { limit: -1 }],
    ['limit 小数', { limit: 1.5 }],
    ['limit 文字列', { limit: '3' }],
    ['limit NaN', { limit: NaN }],
    ['limit Infinity', { limit: Infinity }],
    ['limit null', { limit: null }],
  ];
  for (const [label, opts] of BAD) {
    it(label, () => {
      expect(() => vfs().listFiles(USER_PRINCIPAL, { path: 'data', ...opts })).toThrow(
        expect.objectContaining({ code: 'EINVAL' }),
      );
    });
  }

  it('悪い値は、無いパスより先に断る', () => {
    expect(() => vfs().listFiles(USER_PRINCIPAL, { path: 'nope', limit: 0 })).toThrow(
      expect.objectContaining({ code: 'EINVAL' }),
    );
  });

  it('undefined は指定なし', () => {
    expect(list({ name: undefined, exclude: undefined, orderBy: undefined, limit: undefined })).toEqual(list({}));
  });
});

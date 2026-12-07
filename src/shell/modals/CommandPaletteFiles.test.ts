/**
 * src/shell/modals/CommandPaletteFiles.test.ts
 * コマンドパレットのファイルの項目（T-1389）: 同じ問いに、同じ項目が同じ順で出る
 *
 * パレットは 1 打鍵ごとに根から全部を列挙する。列挙の作りを軽くしても、出る物は変えない ——
 * その約束をここで守る（本物の VfsService を、IndexedDB の無い索引で起こす）。
 *   ファイルだけ（フォルダは出ない）／名前＋パスに当たる物／点数／絵／副題／並び（パスの localeCompare 順のまま点数で安定に並ぶ）
 *   isHidden の物は出ない・名前が '.' で始まる物は出る（ignoreHidden を付けていない）・読めない物は出ない
 */

import { describe, it, expect } from 'vitest';
import { CommandPaletteModal } from './CommandPaletteModal';
import { buildVfs, type Spec } from '../../core/vfs/listTestKit';
import { USER_PRINCIPAL } from '../../core/vfs/types';
import { t } from '../../i18n/i18n';

/* eslint-disable @typescript-eslint/no-explicit-any */

const TREE: Record<string, Spec> = {
  'data/notes/readme.md': {},
  'data/notes/Readme.MD': {},
  'data/notes/plan.md': {},
  'data/notes/table.json': {},
  'data/notes/page.html': {},
  'data/notes/x.ts': {},
  'data/notes/y.js': {},
  'data/img/photo.PNG': {},
  'data/img/pic.svg': {},
  'data/md': { kind: 'directory' },
  'data/md/inner.txt': {},
  'data/.hidden/secret.md': {},
  'data/flagged.md': { hidden: true },
  'data/locked': { kind: 'directory', closed: true },
  'data/locked/in.md': {},
  'data/closed.md': { closed: true },
  'memory/md.md': {},
  'memory/日本語メモ.md': {},
  'memory/notes': { kind: 'directory' },
  'memory/notes/a-md.txt': {},
  'system/apps/notes.html': {},
};

function palette() {
  const { vfs } = buildVfs(TREE);
  const p: any = Object.create(CommandPaletteModal.prototype);
  p.vfs = vfs;
  p.appRegistry = { getAllApps: () => [] };
  p.uriRouter = { dispatch: () => {} };
  p.getActivePrincipal = () => USER_PRINCIPAL;
  p.events = {};
  p.input = { value: '' };
  return p;
}

/** ファイルの項目だけ（id が file- で始まる物）。action は比べられないので外す */
function fileItems(p: any, query: string) {
  p.input.value = query;
  return (p._getFilteredItems(query) as any[])
    .filter((it) => it.id.startsWith('file-'))
    .map(({ id, title, subtitle, icon, score }) => ({ id, title, subtitle, icon, score }));
}

/** 並べた後（_updateSearch と同じ: 点数の降順・上位 50）のファイルの題 */
function ranked(p: any, query: string) {
  p.input.value = query;
  return (p._getFilteredItems(query) as any[])
    .sort((a, b) => b.score - a.score)
    .slice(0, 50)
    .filter((it) => it.id.startsWith('file-'))
    .map((it) => it.subtitle);
}

const sub = (path: string) => t('palette.fileSubtitle', { path });

describe('コマンドパレット: ファイルの項目', () => {
  it('"md" … ファイルだけが、パスの順で、点数と絵つきで出る', () => {
    const p = palette();
    const items = fileItems(p, 'md');
    expect(items.map((i) => i.subtitle)).toEqual(
      [
        'data/.hidden/secret.md',
        'data/md/inner.txt',
        'data/notes/plan.md',
        'data/notes/readme.md',
        'data/notes/Readme.MD',
        'memory/md.md',
        'memory/notes/a-md.txt',
        'memory/日本語メモ.md',
      ]
        .sort((a, b) => a.localeCompare(b))
        .map(sub),
    );
    const byPath = Object.fromEntries(items.map((i) => [i.subtitle, i]));
    expect(byPath[sub('memory/md.md')]).toMatchObject({ title: 'md.md', icon: '📝', score: 5 });
    expect(byPath[sub('data/notes/Readme.MD')]).toMatchObject({ title: 'Readme.MD', icon: '📄', score: 1 });
    expect(byPath[sub('data/md/inner.txt')]).toMatchObject({ title: 'inner.txt', icon: '📄', score: 1 });
    for (const i of items) expect(i.id).toMatch(/^file-n\d{6}$/);
  });

  it('絵: .json・.html・.js/.ts・画像（大文字も）', () => {
    const p = palette();
    const icons = Object.fromEntries(fileItems(p, 'data').map((i) => [i.title, i.icon]));
    expect(icons).toMatchObject({
      'table.json': '🔧',
      'page.html': '🌐',
      'x.ts': '📜',
      'y.js': '📜',
      'photo.PNG': '🖼️',
      'pic.svg': '🖼️',
      'readme.md': '📝',
    });
  });

  it('隠し・読めない物は出ない（isHidden・ACL）。. で始まる物は出る', () => {
    const p = palette();
    const subs = fileItems(p, 'md').map((i) => i.subtitle);
    expect(subs).not.toContain(sub('data/flagged.md'));
    expect(subs).not.toContain(sub('data/locked/in.md'));
    expect(subs).not.toContain(sub('data/closed.md'));
    expect(subs).toContain(sub('data/.hidden/secret.md'));
  });

  it('複数の語・点数の順（同じ点数はパスの順のまま）', () => {
    const p = palette();
    const byLocale = (xs: string[]) => [...xs].sort((x, y) => x.localeCompare(y));
    // 点数 = 語ごとに（名前＋' '＋パス が）一致 10・前方一致 5・含む 1 の和
    expect(ranked(p, 'notes md')).toEqual(
      [
        ...byLocale(['memory/md.md', 'system/apps/notes.html']), // 5
        ...byLocale(['data/notes/plan.md', 'data/notes/readme.md', 'data/notes/Readme.MD', 'memory/notes/a-md.txt']), // 2
        ...byLocale([
          'data/.hidden/secret.md',
          'data/md/inner.txt',
          'data/notes/page.html',
          'data/notes/table.json',
          'data/notes/x.ts',
          'data/notes/y.js',
          'memory/日本語メモ.md',
        ]), // 1
      ].map(sub),
    );
    const scores = Object.fromEntries(fileItems(p, 'notes md').map((i) => [i.subtitle, i.score]));
    expect(scores[sub('system/apps/notes.html')]).toBe(5);
    expect(scores[sub('data/notes/plan.md')]).toBe(2);
    expect(scores[sub('data/notes/x.ts')]).toBe(1);
    expect(ranked(p, 'notes.html')).toEqual([sub('system/apps/notes.html')]);
    expect(fileItems(p, 'notes.html')[0].score).toBe(5);
  });

  it('当たらなければファイルの項目は 0', () => {
    expect(fileItems(palette(), 'zzzz-nothing')).toEqual([]);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { TreeView } from './TreeView';
import { treeSource } from './treeViewTestKit';

/**
 * src/shell/panels/TreeViewLazy.test.ts
 * 行が在るのは「祖先が全部開いているノード」だけ（T-1387）
 *
 * 以前の木は全ノードを DOM に載せ、閉じたフォルダの中身は hidden なだけだった。
 * 3.5 万ノードで起動が 1.4〜2.4 秒止まり、DOM が 18 万要素（T-1384 の測り）。
 * いまは最上位と、開いているフォルダの子だけを行にし、1 段の中身は開くその時に訊く。
 *
 * 守るのは:
 *   - 閉じたフォルダの中身は行にも索引にも無い。開くと 1 段だけ訊く。閉じると外す
 *   - 開いていた子は、親を閉じて開き直すと一緒に開く（expandedPaths は残る）
 *   - 差分: 閉じたフォルダへの ATTACH は行を作らない（開くと出る）。開いたフォルダへは並びの位置に入る
 *   - reveal は在るかを確かめてから祖先を開く。無ければ何も変えない
 *   - 全部描き直しても、開いていたところは開いている
 *   - Shift の範囲は見えている行だけ
 */

const meta = () => ({ size: 0, createdAt: 0, updatedAt: 0, version: 1, flags: {}, acl: {} });
const idOf = (path: string) => path.replace(/\//g, '_');
const dir = (name: string, path: string, children: any[] = []): any => ({
  id: idOf(path),
  name,
  path,
  kind: 'directory',
  meta: meta(),
  children,
});
const file = (name: string, path: string): any => ({ id: idOf(path), name, path, kind: 'file', meta: meta() });
const attach = (n: any, parentPath: string | null) => ({
  type: 'ATTACH',
  nodeId: n.id,
  path: n.path,
  node: {
    id: n.id,
    name: n.name,
    kind: n.kind,
    meta: n.meta,
    flags: {},
    parentId: parentPath ? idOf(parentPath) : null,
  },
});

function tree() {
  return [
    dir('data', 'data', [
      dir('a', 'data/a', [
        dir('deep', 'data/a/deep', [file('z.txt', 'data/a/deep/z.txt')]),
        file('x.txt', 'data/a/x.txt'),
      ]),
      file('b.md', 'data/b.md'),
      file('d.md', 'data/d.md'),
    ]),
    file('c.md', 'c.md'),
  ];
}

/** 訊かれた段を数える TreeView を組む */
function setup(t: any[] = tree()) {
  document.body.innerHTML = '<div id="tree"></div>';
  const container = document.getElementById('tree') as HTMLElement;
  const src = treeSource();
  src.set(t);
  const asked: string[] = [];
  const view = new TreeView(container, null, (p) => {
    asked.push(p);
    return src.level(p);
  });
  view.render();
  return { view, src, container, asked };
}

const rowsOf = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('div[data-path]')).map((d) => (d as HTMLElement).dataset.path!);
const rowEl = (c: HTMLElement, p: string) => c.querySelector(`div[data-path="${p}"]`) as HTMLElement | null;
const click = (c: HTMLElement, p: string, init: MouseEventInit = {}) =>
  rowEl(c, p)!.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init }));
const iconOf = (c: HTMLElement, p: string) =>
  (rowEl(c, p)!.querySelector('span:first-child') as HTMLElement).textContent;
const indexSize = (v: TreeView) => (v as any).rows.size as number;

describe('TreeView: 開いたフォルダだけ描く（T-1387）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('起動直後は最上位の行だけ。閉じたフォルダの子は行が無く、訊きもしない', () => {
    const { view, container, asked } = setup();
    expect(rowsOf(container)).toEqual(['data', 'c.md']);
    expect(container.querySelectorAll('li.tree-node').length).toBe(2);
    expect(indexSize(view)).toBe(2);
    expect(asked).toEqual(['']);
  });

  it('開くとその 1 段だけを 1 回訊く（孫は訊かない）', () => {
    const { container, asked } = setup();
    asked.length = 0;
    click(container, 'data');
    expect(asked).toEqual(['data']);
    expect(rowsOf(container)).toEqual(['data', 'data/a', 'data/b.md', 'data/d.md', 'c.md']);
    expect(iconOf(container, 'data')).toBe('📂');
  });

  it('閉じると配下の行が DOM から消え、索引からも落ちる', () => {
    const { view, container } = setup();
    click(container, 'data');
    click(container, 'data/a');
    expect(indexSize(view)).toBe(7); // data・data/a・data/a/deep・data/a/x.txt・data/b.md・data/d.md・c.md
    click(container, 'data');
    expect(rowsOf(container)).toEqual(['data', 'c.md']);
    expect(indexSize(view)).toBe(2);
    expect(iconOf(container, 'data')).toBe('📁');
    // 子の <ul> は残る（見た目のクラスはそのまま）が、空で隠れている
    const ul = rowEl(container, 'data')!.parentElement!.querySelector(':scope > ul') as HTMLElement;
    expect(ul.children.length).toBe(0);
    expect(ul.classList.contains('hidden')).toBe(true);
  });

  it('閉じた親の中で開いていた子は、親を開き直すと一緒に開いて出る', () => {
    const { container, asked } = setup();
    click(container, 'data');
    click(container, 'data/a');
    click(container, 'data');
    asked.length = 0;
    click(container, 'data');
    expect(asked).toEqual(['data', 'data/a']);
    expect(rowsOf(container)).toEqual([
      'data',
      'data/a',
      'data/a/deep',
      'data/a/x.txt',
      'data/b.md',
      'data/d.md',
      'c.md',
    ]);
    expect(iconOf(container, 'data/a')).toBe('📂');
  });

  it('閉じたフォルダへの ATTACH は行を作らず、開くと出る', () => {
    const { view, src, container } = setup();
    const now = tree();
    now[0].children.push(file('new.md', 'data/new.md'));
    src.set(now);
    view.applyMutations([attach(file('new.md', 'data/new.md'), 'data')]);
    expect(rowsOf(container)).toEqual(['data', 'c.md']);
    click(container, 'data');
    expect(rowsOf(container)).toContain('data/new.md');
    expect(container.querySelectorAll('div[data-path="data/new.md"]').length).toBe(1);
  });

  it('開いたフォルダへの ATTACH は、描き直した結果と同じ位置・字下げに入る', () => {
    const { view, container } = setup();
    click(container, 'data');
    view.applyMutations([attach(file('c.md', 'data/c.md'), 'data'), attach(dir('b', 'data/b'), 'data')]);
    expect(rowsOf(container)).toEqual(['data', 'data/a', 'data/b', 'data/b.md', 'data/c.md', 'data/d.md', 'c.md']);
    expect(rowEl(container, 'data/c.md')!.style.paddingLeft).toBe('20px');

    const full = tree();
    full[0].children.push(file('c.md', 'data/c.md'), dir('b', 'data/b'));
    const again = setup(full);
    click(again.container, 'data');
    expect(rowsOf(again.container)).toEqual([
      'data',
      'data/a',
      'data/b',
      'data/b.md',
      'data/c.md',
      'data/d.md',
      'c.md',
    ]);
  });

  it('開いているパスにフォルダが現れたら、その中身も行になる（開いた印のまま空にしない）', () => {
    const { view, src, container } = setup();
    click(container, 'data');
    click(container, 'data/a');
    // 普通の差分の並びでは、開いているパスの行だけが消えることは無い（DETACH は expandedPaths も落とす）。
    // それでも起きたときに「📂 のまま子が無い行」を作らない守り。行だけを手で外して、その状態を作る

    (view as any).rows.get(idOf('data/a')).remove();
    src.set(tree());
    view.applyMutations([attach(dir('a', 'data/a'), 'data')]);
    expect(rowsOf(container)).toContain('data/a/x.txt');
    expect(iconOf(container, 'data/a')).toBe('📂');
  });

  it('reveal: 行の無い深いパスでも、祖先を上から開いて選択する', () => {
    const { view, container } = setup();
    expect(view.reveal('data/a/deep/z.txt')).toBe(true);
    expect(rowsOf(container)).toEqual([
      'data',
      'data/a',
      'data/a/deep',
      'data/a/deep/z.txt',
      'data/a/x.txt',
      'data/b.md',
      'data/d.md',
      'c.md',
    ]);
    expect(rowEl(container, 'data/a/deep/z.txt')!.classList.contains('border-primary')).toBe(true);
    for (const p of ['data', 'data/a', 'data/a/deep']) expect(iconOf(container, p)).toBe('📂');
  });

  it('reveal: 既に開いている祖先は開き直さない（行を作り直さず、在るかを確かめる分しか訊かない）', () => {
    const { view, container, asked } = setup();
    click(container, 'data');
    click(container, 'data/a');
    const before = rowEl(container, 'data/a/x.txt');
    asked.length = 0;
    expect(view.reveal('data/a/x.txt')).toBe(true);
    expect(asked).toEqual(['', 'data', 'data/a']);
    expect(rowEl(container, 'data/a/x.txt')).toBe(before);
  });

  it('reveal: VFS に無いパス（途中まで在る・途中がファイル）は false で、何も変えない', () => {
    const { view, container } = setup();
    click(container, 'c.md');
    const before = rowsOf(container);
    const selected = () =>
      Array.from(container.querySelectorAll('.tree-content.border-primary')).map(
        (d) => (d as HTMLElement).dataset.path,
      );
    expect(selected()).toEqual(['c.md']);
    for (const p of ['data/a/nope/z.txt', 'data/a/x.txt/inner', 'nope', '']) {
      expect(view.reveal(p), p).toBe(false);
      expect(rowsOf(container), p).toEqual(before);
      expect(selected(), p).toEqual(['c.md']);
    }
    // 開いた状態も変えていない（data を開くと、その 1 段だけが出る）
    click(container, 'data');
    expect(rowsOf(container)).toEqual(['data', 'data/a', 'data/b.md', 'data/d.md', 'c.md']);
  });

  it('全部描き直し（フォルダの改名）の後も、開いていたところは開いている。改名された当のフォルダは閉じる', () => {
    const t = [
      dir('data', 'data', [
        dir('a', 'data/a', [file('x.txt', 'data/a/x.txt')]),
        dir('k', 'data/k', [file('y.txt', 'data/k/y.txt')]),
      ]),
    ];
    const { view, src, container } = setup(t);
    click(container, 'data');
    click(container, 'data/a');
    click(container, 'data/k');
    const renamed = [
      dir('data', 'data', [
        dir('a2', 'data/a2', [file('x.txt', 'data/a2/x.txt')]),
        dir('k', 'data/k', [file('y.txt', 'data/k/y.txt')]),
      ]),
    ];
    let full = 0;
    src.provide(() => {
      full++;
      return renamed;
    });
    view.applyMutations([
      { type: 'DETACH', nodeId: idOf('data/a'), path: 'data/a', node: null },
      {
        type: 'ATTACH',
        nodeId: idOf('data/a'),
        path: 'data/a2',
        node: { id: idOf('data/a'), name: 'a2', kind: 'directory', meta: meta(), flags: {}, parentId: idOf('data') },
      },
    ]);
    expect(full).toBe(1);
    expect(rowsOf(container)).toEqual(['data', 'data/a2', 'data/k', 'data/k/y.txt']);
  });

  it('Shift の範囲は見えている行だけ（閉じたフォルダの中身は入らない）', () => {
    const { view, container } = setup();
    click(container, 'data'); // 開く
    click(container, 'c.md');
    click(container, 'data/a', { shiftKey: true });
    let selected: string[] = [];
    view.on('context_menu_request', (paths: string[]) => (selected = paths));
    rowEl(container, 'c.md')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(selected.sort()).toEqual(['c.md', 'data/a', 'data/b.md', 'data/d.md'].sort());
    // Shift のクリックは範囲を選ぶだけで、data/a を開かない
    expect(rowsOf(container)).not.toContain('data/a/x.txt');
  });
});

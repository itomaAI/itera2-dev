// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach, type Mock } from 'vitest';
import { TreeView } from './TreeView';
import { treeSource } from './treeViewTestKit';

/**
 * src/shell/panels/TreeViewIncremental.test.ts
 * 差分更新が木の大きさに依らないこと（T-0544）
 *
 * 以前の差分更新は、1 件ごとに `document.querySelector('div[data-path="…"]')` で行を探し、
 * ディレクトリの ATTACH / DETACH のたびに VFS 全体の木を組んで描き直していた。
 * 木は閉じたフォルダの中身まで DOM に載せているので、どちらも写しの大きさに比例して重い
 * （実測: Firefox・行 22,552 で探索 1 回 約 7ms、描き直し 1 回 0.5〜0.7 秒）。
 * Local Bridge の同期は 1 件ずつ変化を出すので、ホストで 1,000 件消すと画面が 7 秒以上止まった。
 *
 * 行が在るのは祖先が全部開いているノードだけ（T-1387）なので、どの件も差分を当てる前に、見たいフォルダを開いておく。
 *
 * ここで守るのは 3 つ:
 *   1. 行は索引で引く（document を走査しない。相手の木の行も掴まない）
 *   2. 全体の描き直しは、本当に要るとき（ディレクトリの移動・改名、マウントの登録・解除）だけ
 *   3. 差分で当てた結果が、描き直した結果と同じ見た目・並びになる
 */

const meta = () => ({ size: 0, createdAt: 0, updatedAt: 0, version: 1 });
const idOf = (path: string) => path.replace(/\//g, '_');

function dir(name: string, path: string, children: any[] = []): any {
  return { id: idOf(path), name, path, kind: 'directory', meta: meta(), children };
}
function file(name: string, path: string): any {
  return { id: idOf(path), name, path, kind: 'file', meta: meta() };
}
function node(n: any, parentPath: string | null) {
  return {
    id: n.id,
    name: n.name,
    kind: n.kind,
    meta: n.meta,
    flags: {},
    parentId: parentPath ? idOf(parentPath) : null,
  };
}
const attach = (n: any, parentPath: string | null) => ({
  type: 'ATTACH',
  nodeId: n.id,
  path: n.path,
  node: node(n, parentPath),
});
const detach = (path: string) => ({ type: 'DETACH', nodeId: idOf(path), path, node: null });

function mount(html = '<div id="tree"></div>') {
  document.body.innerHTML = html;
  const container = document.getElementById('tree') as HTMLElement;
  const src = treeSource();
  return { view: new TreeView(container, null, src.level), src, container };
}

/** 利用者がフォルダを押して開く（上から順に） */
function open(container: HTMLElement, ...paths: string[]) {
  for (const p of paths) (container.querySelector(`div[data-path="${p}"]`) as HTMLElement).click();
}

/** 画面に出ている行を、木の順（深さ優先）でパスの列にする */
function rowsOf(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('div[data-path]')).map((d) => (d as HTMLElement).dataset.path!);
}

function base() {
  return [
    dir('data', 'data', [
      dir('a', 'data/a', [file('x.txt', 'data/a/x.txt'), file('y.txt', 'data/a/y.txt')]),
      dir('b', 'data/b'),
      file('m.md', 'data/m.md'),
    ]),
  ];
}

describe('TreeView: 差分更新（T-0544）', () => {
  let getTree: Mock<() => any[]>;
  beforeEach(() => {
    document.body.innerHTML = '';
    getTree = vi.fn<() => any[]>(() => base());
  });
  afterEach(() => vi.restoreAllMocks());

  it('ディレクトリを消しても全体を描き直さない。配下の行も一緒に消える（本命）', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/a');
    src.provide(getTree);
    view.applyMutations([detach('data/a/x.txt'), detach('data/a/y.txt'), detach('data/a')]);
    expect(getTree).not.toHaveBeenCalled();
    expect(rowsOf(container)).toEqual(['data', 'data/b', 'data/m.md']);
  });

  it('新しいディレクトリは全体を描き直さずに足す。閉じて現れるので、その中への ATTACH は行を作らず、開くと出る', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/a');
    const c = dir('c', 'data/c');
    src.provide(getTree);
    view.applyMutations([attach(c, 'data'), attach(file('p.txt', 'data/c/p.txt'), 'data/c')]);
    src.provide(getTree);
    view.applyMutations([attach(file('q.txt', 'data/c/q.txt'), 'data/c')]);
    expect(getTree).not.toHaveBeenCalled();
    expect(rowsOf(container)).toEqual([
      'data',
      'data/a',
      'data/a/x.txt',
      'data/a/y.txt',
      'data/b',
      'data/c',
      'data/m.md',
    ]);

    // 開くと、いまの VFS（c と p・q を足した木）に在るものが出る
    const now = base();
    now[0].children.push(dir('c', 'data/c', [file('p.txt', 'data/c/p.txt'), file('q.txt', 'data/c/q.txt')]));
    src.set(now);
    open(container, 'data/c');
    expect(rowsOf(container)).toEqual([
      'data',
      'data/a',
      'data/a/x.txt',
      'data/a/y.txt',
      'data/b',
      'data/c',
      'data/c/p.txt',
      'data/c/q.txt',
      'data/m.md',
    ]);
    // 字下げも描き直したときと同じ（親の 1 段下）
    const q = container.querySelector('div[data-path="data/c/q.txt"]') as HTMLElement;
    expect(q.style.paddingLeft).toBe('32px');
  });

  it('ディレクトリの移動・改名（同じ id の DETACH と ATTACH）は 1 回だけ全体を描き直す', () => {
    const { view, src } = mount();
    src.set(base());
    view.render();
    const moved = { ...dir('a2', 'data/b/a2'), id: idOf('data/a') };
    src.provide(getTree);
    view.applyMutations([
      { type: 'DETACH', nodeId: moved.id, path: 'data/a', node: null },
      { type: 'ATTACH', nodeId: moved.id, path: 'data/b/a2', node: node(moved, 'data/b') },
    ]);
    expect(getTree).toHaveBeenCalledTimes(1);
  });

  it('ファイルの移動は差分で当てる（描き直さない）', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/a', 'data/b');
    const moved = { ...file('x.txt', 'data/b/x.txt'), id: idOf('data/a/x.txt') };
    src.provide(getTree);
    view.applyMutations([
      { type: 'DETACH', nodeId: moved.id, path: 'data/a/x.txt', node: null },
      { type: 'ATTACH', nodeId: moved.id, path: 'data/b/x.txt', node: node(moved, 'data/b') },
    ]);
    expect(getTree).not.toHaveBeenCalled();
    expect(rowsOf(container)).toEqual(['data', 'data/a', 'data/a/y.txt', 'data/b', 'data/b/x.txt', 'data/m.md']);
  });

  it('足した行は並びの位置に入る（ディレクトリが先・名前順）。描き直した結果と同じ', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data');
    src.provide(getTree);
    view.applyMutations([
      attach(file('a.md', 'data/a.md'), 'data'),
      attach(file('z.md', 'data/z.md'), 'data'),
      attach(dir('aa', 'data/aa'), 'data'),
      attach(file('n.md', 'data/n.md'), 'data'),
    ]);
    const incremental = rowsOf(container);

    const again = mount('<div id="tree"></div>');
    const full = base();
    full[0].children.push(
      file('a.md', 'data/a.md'),
      file('z.md', 'data/z.md'),
      dir('aa', 'data/aa'),
      file('n.md', 'data/n.md'),
    );
    again.src.set(full);
    again.view.render();
    open(again.container, 'data');
    expect(incremental).toContain('data/n.md');
    expect(incremental).toEqual(rowsOf(again.container));
  });

  it('行を document から探さない（木の大きさに比例する走査をしない）', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/b');
    const qs = vi.spyOn(Document.prototype, 'querySelector');
    const byId = vi.spyOn(Document.prototype, 'getElementById');
    const muts: any[] = [];
    for (let i = 0; i < 50; i++) muts.push(attach(file(`f${i}.txt`, `data/b/f${i}.txt`), 'data/b'));
    src.provide(getTree);
    view.applyMutations(muts);
    // 足した行が本当に描かれている（閉じたフォルダへ足して何もしなかった、ではない）
    expect(container.querySelectorAll('ul#vfs-children-data_b > li').length).toBe(50);
    src.provide(getTree);
    view.applyMutations(muts.map((m) => detach(m.path)));
    src.provide(getTree);
    view.applyMutations([
      {
        type: 'MUTATE',
        nodeId: idOf('data/m.md'),
        path: 'data/m.md',
        node: node(file('m.md', 'data/m.md'), 'data'),
        changedProperties: ['size'],
      },
    ]);
    expect(qs).not.toHaveBeenCalled();
    expect(byId).not.toHaveBeenCalled();
  });

  it('同じ文書に木が 2 つあっても、相手の木の行を掴まない（エクスプローラとファイル選択）', () => {
    document.body.innerHTML = '<div id="t1"></div><div id="t2"></div>';
    const s1 = treeSource();
    const s2 = treeSource();
    const v1 = new TreeView(document.getElementById('t1') as HTMLElement, null, s1.level);
    const v2 = new TreeView(document.getElementById('t2') as HTMLElement, null, s2.level);
    s1.set(base());
    v1.render();
    s2.set(base());
    v2.render();
    const t1 = document.getElementById('t1') as HTMLElement;
    const t2 = document.getElementById('t2') as HTMLElement;
    open(t1, 'data', 'data/a', 'data/b');
    open(t2, 'data', 'data/a', 'data/b');
    s2.provide(getTree);
    v2.applyMutations([attach(file('only2.txt', 'data/b/only2.txt'), 'data/b'), detach('data/m.md')]);
    expect(rowsOf(t1)).toEqual(['data', 'data/a', 'data/a/x.txt', 'data/a/y.txt', 'data/b', 'data/m.md']);
    expect(rowsOf(t2)).toEqual(['data', 'data/a', 'data/a/x.txt', 'data/a/y.txt', 'data/b', 'data/b/only2.txt']);
  });

  it('描き直したあとは新しい行を引く（索引が古い行を指したままにならない）', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/a');
    // 開いていたところは描き直しても開いている（expandedPaths は残る）。行は作り直される
    src.set(base());
    view.render();
    src.provide(getTree);
    view.applyMutations([attach(file('late.txt', 'data/a/late.txt'), 'data/a')]);
    expect(rowsOf(container)).toContain('data/a/late.txt');
    expect(container.querySelectorAll('div[data-path="data/a/late.txt"]').length).toBe(1);
  });

  it('消したディレクトリと同じ id が後で戻ってきても、古い行の写しに足さない', () => {
    const { view, src, container } = mount();
    src.set(base());
    view.render();
    open(container, 'data', 'data/a');
    src.provide(getTree);
    view.applyMutations([detach('data/a')]);
    // 親の行が無いので、子の ATTACH は何もしない（以前と同じ振る舞い）
    src.provide(getTree);
    view.applyMutations([attach(file('z.txt', 'data/a/z.txt'), 'data/a')]);
    expect(rowsOf(container)).toEqual(['data', 'data/b', 'data/m.md']);
  });
});

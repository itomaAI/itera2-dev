/**
 * tests/guest/loomCore.test.ts
 * Loom の核（`vfs_root/system/lib/loom_core.js`）の試験（T-0531 / T-0532）。
 *
 * 核は画面（system/apps/loom.html）とデーモン（system/services/loom.html）が**同じもの**を読む。
 * ここでは実ファイルをそのまま読み込んで（コピーしない）、
 *   1. 核に同梱した自己試験がすべて通ること
 *   2. 索引の行（本文を持たない札）でも系譜・「運んだか」の判定ができること
 *   3. 画面とデーモンが実際にこの核を読みに行くこと（置き場を動かしたときに片方だけ古いパスを指さないように）
 * を確かめる。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../vfs_root');

/**
 * 核を実ファイルから読み込む。ゲストでは <script> で読まれて window.LoomCore になる。
 * このパッケージは ESM なので require では module.exports が立たない。ソースを評価して取り出す。
 */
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

describe('loom_core', () => {
  it('同梱の自己試験がすべて通る', () => {
    const r = C.selfTest();
    expect(r.results).toEqual([]);
    expect(r.fail).toBe(0);
    expect(r.pass).toBeGreaterThan(20);
  });

  it('本文から導く派生値（索引の行が持つもの）', () => {
    const n = C.parseNode(
      [
        '---',
        'id: T-0001',
        'kind: task',
        'title: t',
        'status: doing',
        'parent: P-0001',
        '---',
        '',
        '## 計画',
        '',
        '- [x] a',
        '- [~] b',
        '- [ ] c',
        '',
        '## 進捗',
        '',
        '- 2026-09-25 10:00 Itera: 着手',
        '### レポート 2026-09-25 11:00',
        '**決定**',
        '- 決めた',
        '',
        '## 成果物',
        '',
      ].join('\n'),
    );
    const d = C.derive(n);
    expect(d.plan).toEqual({ done: 1, doing: 1, total: 3 });
    expect(d.reports).toBe(1);
    expect(d.ownRecaps).toBe(1);
    expect(d.lastLogAt).toBe('2026-09-25 10:00');
    expect(d.sections).toEqual(['計画', '進捗', '成果物']);
  });

  it('本文を持たない行だけで、系譜と「運んだか」を判定できる', () => {
    const row = (id: string, kind: string, status: string, parent: string, extra: Record<string, unknown> = {}) => {
      const meta = { id, kind, title: id, status, parent, ...extra };
      return { meta, d: C.derive({ meta, body: '' }) };
    };
    const p1 = row('P-0001', 'project', 'superseded', '');
    const p2 = row('P-0002', 'project', 'live', '', { supersedes: 'P-0001' });
    const t1 = row('T-0001', 'task', 'done', 'P-0001');
    const t2 = row('T-0002', 'task', 'review', 'P-0001');
    p1.d.completed = ['T-0001'];
    const L = C.lineage([p1, p2, t1, t2]);
    expect(L.owningProject(L.byId('T-0002')).meta.id).toBe('P-0002'); // 継承の後継に着地する
    expect(L.childrenOf('P-0002').map((n: { meta: { id: string } }) => n.meta.id)).toEqual(['T-0001', 'T-0002']);
    expect(L.deliveredAlready(L.byId('T-0001'))).toBe(true); // 親の履歴に「完了: T-0001」がある
    expect(L.deliveredAlready(L.byId('T-0002'))).toBe(false);
  });

  it('画面とデーモンは system/lib/loom_core.js を読む', () => {
    for (const p of ['system/apps/loom.html', 'system/services/loom.html']) {
      const src = readFileSync(resolve(ROOT, p), 'utf-8');
      expect(src, p).toContain('<script src="/system/lib/loom_core.js"></script>');
    }
    const app = readFileSync(resolve(ROOT, 'system/apps/loom.html'), 'utf-8');
    expect(app).toContain("path: 'system/services/loom.html'");
  });

  it('登録簿が新しい置き場を指す', () => {
    const apps = JSON.parse(readFileSync(resolve(ROOT, 'system/registry/apps.json'), 'utf-8'));
    const services = JSON.parse(readFileSync(resolve(ROOT, 'system/registry/services.json'), 'utf-8'));
    expect(apps.find((a: { id: string }) => a.id === 'loom').path).toBe('system/apps/loom.html');
    const d = services.find((s: { id: string }) => s.id === 'loom_daemon');
    expect(d.path).toBe('system/services/loom.html');
    expect(d.autoStart).toBe(true);
  });
});

/**
 * 左の木の行（lineage.treeRows）— T-1380。
 * どの札を・どの順に・どの深さで出すかは核が決め、画面（system/apps/loom.html の renderTree）は行を描くだけ。
 */
type Row = { id: string; depth: number; parent: string | null; kids: number; collapsed: boolean };
const card = (id: string, status: string, parent = '', extra: Record<string, unknown> = {}) => {
  const meta = { id, kind: id.startsWith('P-') ? 'project' : 'task', title: id, status, parent, ...extra };
  return { meta, d: C.derive({ meta, body: '' }) };
};
const shape = (rows: Row[]) => rows.map((r) => `${r.id}:${r.depth}`);
/**
 * P-0001 ─ P-0002 ─ T-0003 ─ T-0004 ─ T-0005        （タスクは 3 段）
 *        │        └ T-0006（完了）
 *        ├ T-0007（完了）─ T-0008（質問待ち）          （閉じた札の下に開いた札）
 *        └ T-0009
 * P-0010（凍結）─ T-0011（完了）
 * T-0012（親 P-9999 は板に無い）
 */
const sampleBoard = () => [
  card('P-0001', 'live'),
  card('P-0002', 'live', 'P-0001'),
  card('T-0003', 'todo', 'P-0002'),
  card('T-0004', 'review', 'T-0003'),
  card('T-0005', 'doing', 'T-0004'),
  card('T-0006', 'done', 'P-0002'),
  card('T-0007', 'done', 'P-0001'),
  card('T-0008', 'blocked', 'T-0007'),
  card('T-0009', 'inbox', 'P-0001'),
  card('P-0010', 'frozen'),
  card('T-0011', 'done', 'P-0010'),
  card('T-0012', 'todo', 'P-9999'),
];

describe('loom_core: 左の木の行（treeRows）', () => {
  it('開いた札を、プロジェクト → タスクの順に、深さの上限なく出す。閉じた札は開いた子孫が居るときだけ残す', () => {
    const rows: Row[] = C.lineage(sampleBoard()).treeRows({ showClosed: false, showTasks: true });
    expect(shape(rows)).toEqual([
      'P-0001:0',
      'P-0002:1',
      'T-0003:2',
      'T-0004:3',
      'T-0005:4',
      'T-0007:1', // 完了だが、下に質問待ちが居る
      'T-0008:2',
      'T-0009:1',
      'T-0012:0', // 親が板に無い札は捨てずに根として出す
    ]);
  });

  it('閉じたものも出すと、板の札がすべて 1 度ずつ出る', () => {
    const board = sampleBoard();
    const rows: Row[] = C.lineage(board).treeRows({ showClosed: true, showTasks: true });
    expect(shape(rows)).toEqual([
      'P-0001:0',
      'P-0002:1',
      'T-0003:2',
      'T-0004:3',
      'T-0005:4',
      'T-0006:2',
      'T-0007:1',
      'T-0008:2',
      'T-0009:1',
      'P-0010:0',
      'T-0011:1',
      'T-0012:0',
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(board.length);
  });

  it('畳んだ札の下は出さない。畳んだ枝の子を根として描き直さない', () => {
    const rows: Row[] = C.lineage(sampleBoard()).treeRows({
      showClosed: false,
      showTasks: true,
      collapsed: new Set(['P-0002']),
    });
    expect(shape(rows)).toEqual(['P-0001:0', 'P-0002:1', 'T-0007:1', 'T-0008:2', 'T-0009:1', 'T-0012:0']);
    const p2 = rows.find((r) => r.id === 'P-0002')!;
    expect(p2.collapsed).toBe(true);
    expect(p2.kids).toBe(2);
    expect(rows.find((r) => r.id === 'T-0009')!.kids).toBe(0);
  });

  it('parent は、その行が描かれた親（1 つ上の深さの直前の行）', () => {
    const rows: Row[] = C.lineage(sampleBoard()).treeRows({ showClosed: true, showTasks: true });
    const stack: string[] = [];
    for (const r of rows) {
      stack.length = r.depth;
      expect(r.parent, r.id).toBe(r.depth ? stack[r.depth - 1] : null);
      stack[r.depth] = r.id;
    }
    expect(rows.find((r) => r.id === 'T-0005')!.parent).toBe('T-0004');
  });

  it('継承: 前任の子は前任と後継の両方の子に数えられるが、描かれるのは 1 度だけ', () => {
    const board = [
      card('P-0020', 'superseded'),
      card('T-0021', 'todo', 'P-0020'),
      card('P-0022', 'live', '', { supersedes: 'P-0020' }),
    ];
    const L = C.lineage(board);
    expect(L.childrenOf('P-0022').map((n: { meta: { id: string } }) => n.meta.id)).toEqual(['T-0021']);
    for (const showClosed of [false, true]) {
      const rows: Row[] = L.treeRows({ showClosed, showTasks: true });
      expect(rows.filter((r) => r.id === 'T-0021').length, `showClosed=${showClosed}`).toBe(1);
      expect(rows.map((r) => r.id).sort()).toEqual(['P-0020', 'P-0022', 'T-0021']);
    }
  });

  it('親が輪になっていても止まる', () => {
    const board = [card('P-0030', 'live'), card('T-0031', 'done', 'T-0032'), card('T-0032', 'done', 'T-0031')];
    const L = C.lineage(board);
    expect(shape(L.treeRows({ showClosed: false, showTasks: true }))).toEqual(['P-0030:0']);
    expect(shape(L.treeRows({ showClosed: true, showTasks: true }))).toEqual(['P-0030:0', 'T-0031:0', 'T-0032:1']);
  });
});

describe('loom_core: 左の木の行（treeRows）— タスクを出さないとき', () => {
  it('プロジェクトだけが出る（歩かなかったタスクを、辿り着けない札として根に並べない）', () => {
    const L = C.lineage(sampleBoard());
    expect(shape(L.treeRows({ showClosed: false, showTasks: false }))).toEqual(['P-0001:0', 'P-0002:1']);
    expect(shape(L.treeRows({ showClosed: true, showTasks: false }))).toEqual(['P-0001:0', 'P-0002:1', 'P-0010:0']);
  });
});

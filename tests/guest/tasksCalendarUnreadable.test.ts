/**
 * tests/guest/tasksCalendarUnreadable.test.ts
 * タスク（system/apps/tasks.html）・カレンダー（system/apps/calendar.html）: 読めなかった月を、無かったことにして書き戻さない（T-1435）
 *
 * 守りたいこと:
 *   - 月のファイルが読めなかった（中身がこの端末に無く取り寄せられない・JSON として壊れている）とき、
 *     足す・変える・消す・移すは失敗し、そのファイルには何も書かない
 *     （既定値の [] から始めて書くと、その月は「今回の 1 件だけ」になる。同期の下では、それが向こう側へ上がる）
 *   - 無い月は、空から作る（「まだ無いこと」を条件に）
 *   - 読める月は、読んだ版に対して書く（その間に AI・取り込みが書いていたら、読み直して当て直す）
 *   - 月をまたぐ移動は、移す先に足してから元の月から外す（移す先が読めないとき、予定は元の月に残る）
 *   - 書けなかったことは画面に出し、入力は残す
 *   - 表示の読み: 「無い」だけを空として扱い、読めなかった月は空に見せない
 *   - 読めていない月が在るとき、その上のマウント表が変わったら読み直す
 *
 * 実装はコピーしない（README）。std.js はそのまま読み込み、各アプリの API の塊を HTML から取り出して、
 * 偽の MetaOS.fs（版・ENOENT・ESTUB・ESTALE を持つ）の上で動かす。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string) => readFileSync(resolve(__dirname, '../../vfs_root/system', p), 'utf-8');
const STD = read('core/std.js');
const TASKS = read('apps/tasks.html');
const CAL = read('apps/calendar.html');

function cut(src: string, name: string, from: string, to: string): string {
  const a = src.indexOf(from);
  const b = a < 0 ? -1 : src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`${name} から取り出せなかった: ${from}`);
  return src.slice(a, b);
}

type Entry = { content: string; version: number; stub?: boolean };

function fakeOs(initial: Record<string, Entry | string> = {}) {
  const files = new Map<string, Entry>();
  for (const [p, v] of Object.entries(initial))
    files.set(p, typeof v === 'string' ? { content: v, version: 1 } : { ...v });
  const writes: Array<{ path: string; content: string; opts: any }> = [];
  const hooks: { beforeWrite?: (path: string) => void } = {};
  const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
  const fs = {
    read: async (path: string, opts: any = {}) => {
      const f = files.get(path);
      if (!f) throw fail('ENOENT', `File not found: ${path}`);
      if (f.stub)
        throw fail('ESTUB', `Failed to fetch missing content for ${path}: the contents are not on this device.`);
      return opts.withVersion ? { content: f.content, version: f.version } : f.content;
    },
    write: async (path: string, content: string, opts: any = {}) => {
      const hook = hooks.beforeWrite;
      if (hook) hook(path);
      const f = files.get(path);
      const current = f ? f.version : 0;
      if (opts.ifVersion !== undefined && opts.ifVersion !== current) throw fail('ESTALE', `Stale write to ${path}`);
      if (f && !opts.overwrite) throw fail('EEXIST', `File already exists at ${path}.`);
      files.set(path, { content, version: current + 1 });
      writes.push({ path, content, opts });
      return `Wrote ${path}`;
    },
    list: async (dir: string) => {
      const under = [...files.keys()].filter((p) => p.startsWith(dir + '/')).sort();
      if (!under.length) throw fail('ENOENT', `Path not found: ${dir}`);
      return under;
    },
    exists: async (path: string) => files.has(path),
  };
  const logged: string[] = [];
  const win: any = { MetaOS: { fs } };
  new Function('window', STD)(win);
  win.App.AI.logEvent = (_m: string, type: string) => void logged.push(type);
  const json = (p: string) => JSON.parse(files.get(p)!.content);
  const snapshot = () => JSON.stringify([...files.entries()]);
  return { App: win.App, MetaOS: win.MetaOS, win, files, writes, hooks, logged, json, snapshot };
}

const STUB: Entry = { content: '', version: 1, stub: true };
const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: any) => e,
  );

// ============================================================
// タスク
// ============================================================
const T12 = 'data/apps/tasks/2026-12.json';
const T11 = 'data/apps/tasks/2026-11.json';
const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `task ${id}`,
  status: 'pending',
  dueDate: '',
  priority: 'medium',
  ...extra,
});

function bootTasks(initial: Record<string, Entry | string> = {}) {
  const os = fakeOs(initial);
  const src = cut(TASKS, 'tasks.html', 'const DOM = (id) => document.getElementById(id);', 'const GroupUI = {');
  const State: any = { loadErrors: [], showCompleted: false };
  const TaskAPI = new Function(
    'App',
    'MetaOS',
    'window',
    'document',
    'State',
    'currentMonthKey',
    `${src}\nreturn TaskAPI;`,
  )(os.App, os.MetaOS, os.win, { getElementById: () => null }, State, () => '2026-12');
  return { ...os, TaskAPI, State };
}

describe('tasks.html — TaskAPI.addTask', () => {
  it('unreadable month (stub that cannot be fetched): fails, writes nothing, the stub stays, no "added" event', async () => {
    const t = bootTasks({ [T12]: STUB });
    const err = await rejection(t.TaskAPI.addTask('new one'));
    expect(err).toBeTruthy();
    expect(err.code).toBe('ESTUB');
    expect(t.writes).toHaveLength(0);
    expect(t.files.get(T12)).toEqual(STUB);
    expect(t.logged).toEqual([]);
  });

  it('month that is not valid JSON: fails, the text stays as it was', async () => {
    const before = '[{"id":"k1","title":"kept"},';
    const t = bootTasks({ [T12]: before });
    expect(await rejection(t.TaskAPI.addTask('new one'))).toBeTruthy();
    expect(t.files.get(T12)!.content).toBe(before);
    expect(t.writes).toHaveLength(0);
  });

  it('month that is JSON but not a list: fails, nothing is written', async () => {
    const t = bootTasks({ [T12]: '{"a":1}' });
    expect(await rejection(t.TaskAPI.addTask('new one'))).toBeTruthy();
    expect(t.writes).toHaveLength(0);
  });

  it('missing month: created from empty, on the condition that it does not exist yet', async () => {
    const t = bootTasks();
    const added = await t.TaskAPI.addTask('  first  ', '2026-12-24', 'high');
    expect(t.json(T12)).toEqual([added]);
    expect(added.title).toBe('first');
    expect(added.dueDate).toBe('2026-12-24');
    expect(t.writes[0].opts.ifVersion).toBe(0);
    expect(t.logged).toEqual(['task_added']);
  });

  it('readable month: appended, written against the version that was read', async () => {
    const t = bootTasks({ [T12]: { content: JSON.stringify([task('r1'), task('r2')]), version: 5 } });
    const added = await t.TaskAPI.addTask('third');
    expect(t.json(T12).map((x: any) => x.id)).toEqual(['r1', 'r2', added.id]);
    expect(t.writes[0].opts.ifVersion).toBe(5);
  });

  it('another writer adds a task between the read and the write: both stay', async () => {
    const t = bootTasks({ [T12]: JSON.stringify([task('r1')]) });
    let once = true;
    t.hooks.beforeWrite = (path) => {
      if (!once || path !== T12) return;
      once = false;
      const f = t.files.get(T12)!;
      t.files.set(T12, { content: JSON.stringify([...JSON.parse(f.content), task('ai')]), version: f.version + 1 });
    };
    const added = await t.TaskAPI.addTask('mine');
    expect(t.json(T12).map((x: any) => x.id)).toEqual(['r1', 'ai', added.id]);
  });
});

describe('tasks.html — TaskAPI update / toggle / delete', () => {
  it('the task is in a readable month and another month is unreadable: updated; the unreadable month is not touched', async () => {
    const t = bootTasks({ [T11]: STUB, [T12]: { content: JSON.stringify([task('a'), task('b')]), version: 2 } });
    expect(await t.TaskAPI.updateTask('b', { title: 'B2' })).toBe(true);
    expect(t.json(T12)[1].title).toBe('B2');
    expect(t.writes.map((w) => w.path)).toEqual([T12]);
    expect(t.writes[0].opts.ifVersion).toBe(2);
    expect(t.files.get(T11)).toEqual(STUB);
  });

  it('the id is in no readable month and one month is unreadable: fails instead of answering "not found"; nothing is written', async () => {
    const t = bootTasks({ [T11]: STUB, [T12]: JSON.stringify([task('a')]) });
    const before = t.snapshot();
    const err = await rejection(t.TaskAPI.updateTask('r1', { title: 'x' }));
    expect(err).toBeTruthy();
    expect(err.code).toBe('ESTUB');
    expect(t.snapshot()).toBe(before);
  });

  it('the id is nowhere and every month is readable: false, nothing is written', async () => {
    const t = bootTasks({ [T11]: JSON.stringify([task('z')]), [T12]: JSON.stringify([task('a')]) });
    expect(await t.TaskAPI.updateTask('nope', { title: 'x' })).toBe(false);
    expect(t.writes).toHaveLength(0);
  });

  it('toggle and delete work on a readable month (and are written against the version)', async () => {
    const t = bootTasks({ [T12]: { content: JSON.stringify([task('a'), task('b')]), version: 3 } });
    expect(await t.TaskAPI.toggleTask('a')).toBe(true);
    expect(t.json(T12)[0].status).toBe('completed');
    expect(await t.TaskAPI.deleteTask('a')).toBe(true);
    expect(t.json(T12).map((x: any) => x.id)).toEqual(['b']);
    expect(t.writes.map((w) => w.opts.ifVersion)).toEqual([3, 4]);
    expect(t.logged).toEqual(['task_deleted']);
  });

  it('toggle on an unreadable month only: fails, the stub stays', async () => {
    const t = bootTasks({ [T12]: STUB });
    expect(await rejection(t.TaskAPI.toggleTask('r1'))).toBeTruthy();
    expect(t.files.get(T12)).toEqual(STUB);
  });
});

describe('tasks.html — reading for display (kept)', () => {
  it('getTasks lists the unreadable files instead of dropping them, and remembers their paths', async () => {
    const t = bootTasks({ [T11]: STUB, [T12]: JSON.stringify([task('a')]) });
    const all = await t.TaskAPI.getTasks();
    expect(all.map((x: any) => x.id)).toEqual(['a']);
    expect(t.State.loadErrors).toHaveLength(1);
    expect(t.State.loadErrors[0]).toContain(T11);
    expect(t.State.unreadable).toEqual([T11]);
  });
});

describe('tasks.html — the page reports a failed write and keeps the input', () => {
  function page(addImpl: () => Promise<unknown>) {
    const els: Record<string, { value: string }> = {
      'task-input': { value: 'new one' },
      'task-date': { value: '2026-12-24' },
      'task-priority': { value: 'high' },
    };
    const notes: Array<{ message: string; type: string }> = [];
    let rendered = 0;
    const src = cut(TASKS, 'tasks.html', 'async function addTask() {', 'async function toggle(id) {');
    const head = cut(TASKS, 'tasks.html', 'function reportWriteError(', 'async function addTask() {');
    const addTask = new Function('document', 'TaskAPI', 'AppUI', 'render', 't', `${head}\n${src}\nreturn addTask;`)(
      { getElementById: (id: string) => els[id] },
      { addTask: addImpl },
      { notify: (message: string, type: string) => notes.push({ message, type }) },
      () => void rendered++,
      (k: string) => (k === 'saveFailed' ? 'Could not save: ' : k),
    );
    return { addTask, els, notes, rendered: () => rendered };
  }

  it('failure: does not throw, shows the reason as an error, keeps what was typed', async () => {
    const p = page(async () => {
      throw Object.assign(new Error('the contents are not on this device'), { code: 'ESTUB' });
    });
    await p.addTask();
    expect(p.notes).toHaveLength(1);
    expect(p.notes[0].type).toBe('error');
    expect(p.notes[0].message).toContain('the contents are not on this device');
    expect(p.els['task-input'].value).toBe('new one');
    expect(p.els['task-date'].value).toBe('2026-12-24');
  });

  it('success: clears the input and redraws', async () => {
    const p = page(async () => ({}));
    await p.addTask();
    expect(p.notes).toHaveLength(0);
    expect(p.els['task-input'].value).toBe('');
    expect(p.rendered()).toBe(1);
  });
});

// ============================================================
// カレンダー
// ============================================================
const E12 = 'data/apps/events/2026-12.json';
const E11 = 'data/apps/events/2026-11.json';
const E01 = 'data/apps/events/2027-01.json';
const ev = (id: string, date: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `ev ${id}`,
  date,
  time: '',
  endTime: '',
  note: '',
  ...extra,
});

function bootCal(initial: Record<string, Entry | string> = {}) {
  const os = fakeOs(initial);
  const src = cut(CAL, 'calendar.html', '// --- Domain API ---', '// --- State Management ---');
  const CalendarAPI = new Function('App', 'MetaOS', 'window', `${src}\nreturn CalendarAPI;`)(os.App, os.MetaOS, os.win);
  return { ...os, CalendarAPI };
}

describe('calendar.html — CalendarAPI.addEvent / deleteEvent', () => {
  it('addEvent into an unreadable month: fails, writes nothing, the stub stays', async () => {
    const t = bootCal({ [E12]: STUB });
    const err = await rejection(t.CalendarAPI.addEvent('new', '2026-12-20', '10:00'));
    expect(err).toBeTruthy();
    expect(err.code).toBe('ESTUB');
    expect(t.writes).toHaveLength(0);
    expect(t.files.get(E12)).toEqual(STUB);
    expect(t.logged).toEqual([]);
  });

  it('addEvent into a missing month: created (ifVersion 0); into a readable month: appended against its version', async () => {
    const t = bootCal({ [E11]: { content: JSON.stringify([ev('g1', '2026-11-05')]), version: 4 } });
    const a = await t.CalendarAPI.addEvent('new', '2026-12-20');
    const b = await t.CalendarAPI.addEvent('more', '2026-11-21');
    expect(t.json(E12)).toEqual([a]);
    expect(t.json(E11).map((x: any) => x.id)).toEqual(['g1', b.id]);
    expect(t.writes.map((w) => w.opts.ifVersion)).toEqual([0, 4]);
  });

  it('deleteEvent in an unreadable month: fails instead of answering "not found"', async () => {
    const t = bootCal({ [E12]: STUB });
    expect(await rejection(t.CalendarAPI.deleteEvent('re1', '2026-12-05'))).toBeTruthy();
    expect(t.files.get(E12)).toEqual(STUB);
  });

  it('deleteEvent in a missing month: false, and the file is not created', async () => {
    const t = bootCal();
    expect(await t.CalendarAPI.deleteEvent('x', '2026-12-05')).toBe(false);
    expect(t.files.has(E12)).toBe(false);
  });

  it('deleteEvent in a readable month: removes just that one', async () => {
    const t = bootCal({ [E12]: JSON.stringify([ev('a', '2026-12-01'), ev('b', '2026-12-02')]) });
    expect(await t.CalendarAPI.deleteEvent('a', '2026-12-01')).toBe(true);
    expect(t.json(E12).map((x: any) => x.id)).toEqual(['b']);
    expect(await t.CalendarAPI.deleteEvent('zzz', '2026-12-01')).toBe(false);
    expect(t.writes).toHaveLength(1);
  });
});

describe('calendar.html — CalendarAPI.updateEvent', () => {
  const upd = (over: Record<string, unknown>) => ({ title: 'T', time: '', endTime: '', note: '', ...over });

  it('same month, unreadable: fails, the stub stays', async () => {
    const t = bootCal({ [E12]: STUB });
    expect(
      await rejection(t.CalendarAPI.updateEvent('re1', upd({ date: '2026-12-05', originalDate: '2026-12-05' }))),
    ).toBeTruthy();
    expect(t.files.get(E12)).toEqual(STUB);
  });

  it('same month: edits in place — keeps the id and the keys it does not know', async () => {
    const t = bootCal({
      [E12]: JSON.stringify([ev('g@google.com', '2026-12-05', { allDay: true, source: 'google' })]),
    });
    const merged = await t.CalendarAPI.updateEvent(
      'g@google.com',
      upd({ title: ' new ', date: '2026-12-06', originalDate: '2026-12-05' }),
    );
    expect(merged.id).toBe('g@google.com');
    expect(t.json(E12)).toEqual([
      { ...ev('g@google.com', '2026-12-06', { allDay: true, source: 'google' }), title: 'new' },
    ]);
  });

  it('id not found: null, nothing is written', async () => {
    const t = bootCal({ [E12]: JSON.stringify([ev('a', '2026-12-05')]) });
    expect(await t.CalendarAPI.updateEvent('nope', upd({ date: '2026-12-05', originalDate: '2026-12-05' }))).toBe(null);
    expect(t.writes).toHaveLength(0);
  });

  it('across months, destination unreadable: fails — the event is still in its month, the destination is not touched', async () => {
    const t = bootCal({ [E01]: JSON.stringify([ev('mv1', '2027-01-10')]), [E11]: STUB });
    const before = t.snapshot();
    const err = await rejection(
      t.CalendarAPI.updateEvent('mv1', upd({ date: '2026-11-15', originalDate: '2027-01-10' })),
    );
    expect(err).toBeTruthy();
    expect(err.code).toBe('ESTUB');
    expect(t.snapshot()).toBe(before);
  });

  it('across months: added to the destination first, then removed from the source (id kept)', async () => {
    const t = bootCal({
      [E01]: JSON.stringify([ev('mv1', '2027-01-10', { source: 'google' }), ev('stay', '2027-01-11')]),
      [E12]: JSON.stringify([ev('d1', '2026-12-01')]),
    });
    const merged = await t.CalendarAPI.updateEvent(
      'mv1',
      upd({ title: 'moved', date: '2026-12-15', originalDate: '2027-01-10' }),
    );
    expect(merged.id).toBe('mv1');
    expect(t.json(E12).map((x: any) => x.id)).toEqual(['d1', 'mv1']);
    expect(t.json(E12)[1]).toMatchObject({ title: 'moved', date: '2026-12-15', source: 'google' });
    expect(t.json(E01).map((x: any) => x.id)).toEqual(['stay']);
    expect(t.writes.map((w) => w.path)).toEqual([E12, E01]);
  });

  it('across months, into a month that does not exist yet: the month is created', async () => {
    const t = bootCal({ [E01]: JSON.stringify([ev('mv1', '2027-01-10')]) });
    await t.CalendarAPI.updateEvent('mv1', upd({ date: '2026-12-15', originalDate: '2027-01-10' }));
    expect(t.json(E12).map((x: any) => x.id)).toEqual(['mv1']);
    expect(t.json(E01)).toEqual([]);
  });

  it('across months, the destination already holds that id (an earlier move stopped halfway): no duplicate', async () => {
    const t = bootCal({
      [E01]: JSON.stringify([ev('mv1', '2027-01-10')]),
      [E12]: JSON.stringify([ev('mv1', '2026-12-15'), ev('d1', '2026-12-01')]),
    });
    await t.CalendarAPI.updateEvent('mv1', upd({ title: 'again', date: '2026-12-16', originalDate: '2027-01-10' }));
    const dst = t.json(E12);
    expect(dst.filter((x: any) => x.id === 'mv1')).toHaveLength(1);
    expect(dst.find((x: any) => x.id === 'mv1').date).toBe('2026-12-16');
    expect(t.json(E01)).toEqual([]);
  });
});

describe('calendar.html — reading for display', () => {
  it('a missing month is "no events"', async () => {
    const t = bootCal();
    expect(await t.CalendarAPI.getEvents('2026-12')).toEqual([]);
  });

  it('an unreadable month is not shown as "no events": it throws, naming the file', async () => {
    const t = bootCal({ [E12]: STUB });
    const err = await rejection(t.CalendarAPI.getEvents('2026-12'));
    expect(err).toBeTruthy();
    expect(String(err.message)).toContain(E12);
  });

  it('a broken month throws (as before); a readable month comes back sorted by date', async () => {
    const t = bootCal({ [E11]: '[{', [E12]: JSON.stringify([ev('b', '2026-12-09'), ev('a', '2026-12-02')]) });
    expect(await rejection(t.CalendarAPI.getEvents('2026-11'))).toBeTruthy();
    expect((await t.CalendarAPI.getEvents('2026-12')).map((x: any) => x.id)).toEqual(['a', 'b']);
  });
});

describe('calendar.html — the page reports a failed write and keeps the form', () => {
  function page(impl: { updateEvent?: () => Promise<unknown>; addEvent?: () => Promise<unknown> }) {
    const values: Record<string, string> = {
      id: '',
      title: 'new',
      date: '2026-12-20',
      time: '',
      'end-time': '',
      note: '',
      'original-date': '',
    };
    const calls: string[] = [];
    const notes: Array<{ message: string; type: string }> = [];
    const head = cut(CAL, 'calendar.html', 'function reportWriteError(', 'async function saveEventForm() {');
    const src = cut(CAL, 'calendar.html', 'async function saveEventForm() {', 'async function deleteEvent(id) {');
    const saveEventForm = new Function(
      'DOM',
      'AppUI',
      'CalendarAPI',
      'cancelEventForm',
      'render',
      'openDayModal',
      'LOCALE',
      `${head}\n${src}\nreturn saveEventForm;`,
    )(
      (id: string) => ({ value: values[id.replace('edit-event-', '')] }),
      {
        showLoading: () => void calls.push('showLoading'),
        hideLoading: () => void calls.push('hideLoading'),
        notify: (message: string, type: string) => notes.push({ message, type }),
      },
      { addEvent: impl.addEvent || (async () => ({})), updateEvent: impl.updateEvent || (async () => ({})) },
      () => void calls.push('cancelEventForm'),
      async () => void calls.push('render'),
      () => void calls.push('openDayModal'),
      'en-US',
    );
    return { saveEventForm, calls, notes };
  }

  it('failure: the loading cover is taken down, the form stays open, the reason is shown as an error', async () => {
    const p = page({
      addEvent: async () => {
        throw Object.assign(new Error('the contents are not on this device'), { code: 'ESTUB' });
      },
    });
    await p.saveEventForm();
    expect(p.calls).toContain('hideLoading');
    expect(p.calls).not.toContain('cancelEventForm');
    expect(p.notes).toHaveLength(1);
    expect(p.notes[0].type).toBe('error');
    expect(p.notes[0].message).toContain('the contents are not on this device');
  });

  it('success: closes the form and redraws (as before)', async () => {
    const p = page({});
    await p.saveEventForm();
    expect(p.calls).toEqual(['showLoading', 'hideLoading', 'cancelEventForm', 'render', 'openDayModal']);
    expect(p.notes).toHaveLength(0);
  });
});

// ============================================================
// マウント表の変更で読み直すか（両方のアプリに同じ判定）
// ============================================================
describe.each([
  ['tasks.html', TASKS],
  ['calendar.html', CAL],
])('%s — mountChangeCovers', (name, SRC) => {
  const a = SRC.indexOf('function mountChangeCovers(');
  const b = a < 0 ? -1 : SRC.indexOf('\n      }\n', a);
  const load = () => {
    if (a < 0 || b < 0) throw new Error(`${name} から取り出せなかった: function mountChangeCovers(`);
    return new Function(`${SRC.slice(a, b + 9)}\nreturn mountChangeCovers;`)() as (
      m: unknown,
      paths: string[],
    ) => boolean;
  };
  const mount = (path: string) => ({ path, type: 'MUTATE', changedProperties: ['isMountPoint'] });

  it('a mount-table change at or above an unreadable file → true', () => {
    const f = load();
    expect(f(mount(''), ['data/apps/tasks/2026-12.json'])).toBe(true);
    expect(f(mount('data/apps'), ['data/apps/tasks/2026-12.json'])).toBe(true);
    expect(f(mount('data/apps/tasks/2026-12.json'), ['data/apps/tasks/2026-12.json'])).toBe(true);
  });

  it('elsewhere, a look-alike prefix, an ordinary change, or nothing unreadable → false', () => {
    const f = load();
    expect(f(mount('drive'), ['data/apps/tasks/2026-12.json'])).toBe(false);
    expect(f(mount('data/app'), ['data/apps/tasks/2026-12.json'])).toBe(false);
    expect(
      f({ path: 'data/apps/tasks/2026-12.json', type: 'MUTATE', changedProperties: ['updatedAt'] }, [
        'data/apps/tasks/2026-12.json',
      ]),
    ).toBe(false);
    expect(f({ path: 'data/apps' }, ['data/apps/tasks/2026-12.json'])).toBe(false);
    expect(f(mount(''), [])).toBe(false);
    expect(f(undefined, ['data/apps/tasks/2026-12.json'])).toBe(false);
  });
});

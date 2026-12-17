/**
 * tests/guest/notesUnloaded.test.ts
 * ノート（system/apps/notes.html）: 読めていない文書を、読めたことにしない（T-1430）
 *
 * 守りたいこと（notes.html の「editorPath … 編集欄がいまどの文書の本文を持っているか」から導かれること）:
 *   - 編集欄を「いまの文書の本文を持っている」ことにするのは、読みが済んだときだけ。モードの切り替えはそれをしない
 *     （読みに失敗した文書で「編集」を押して打つと、空や前の文書の本文が、その文書に保存されていた）
 *   - 読めていない文書では、編集欄を出さない・前の文書の本文を描かない（骨組み・失敗の枠のまま）
 *   - 前の「開く」の読みが後から届いても、いまの文書には当てない
 *   - 読めていない文書は、その上のマウント表が変わったら読み直す
 *     （起動の直後、同期のプロバイダが名乗る前の読みは失敗する。OS はそれを覚えておかない）
 *
 *   - 編集した文書から離れるときは、離れる前に保存を出す（自動保存の待ち 1 秒の間に別の文書を開くと、その編集が保存されなかった）
 *
 * 実装はコピーしない（README）。notes.html から 状態・判定・setMode・openNote を取り出して、偽の DOM と偽の MetaOS.fs の上で動かす。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(__dirname, '../../vfs_root/system/apps/notes.html'), 'utf-8');

function cut(from: string, to: string): string {
  const a = SRC.indexOf(from);
  const b = a < 0 ? -1 : SRC.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`notes.html から取り出せなかった: ${from}`);
  return SRC.slice(a, b);
}

function boot() {
  const state = cut('let currentPath = null;', 'function toggleSidebar()');
  const flowRaw = cut('function setMode(mode) {', 'function protectMath(');
  // 末尾に付いてくる protectMath の説明（/** … の頭）は捨てる
  const flow = flowRaw.slice(0, flowRaw.lastIndexOf('/**'));

  const els = new Map<string, any>();
  const mk = (cls: string) => {
    const set = new Set(cls.split(' ').filter(Boolean));
    return {
      classList: {
        add: (c: string) => set.add(c),
        remove: (c: string) => set.delete(c),
        contains: (c: string) => set.has(c),
      },
      className: '',
      value: '',
      textContent: '',
      innerHTML: '',
      focus() {},
    };
  };
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, mk(id === 'markdown-editor-container' ? 'hidden' : ''));
    return els.get(id);
  };
  const document = { getElementById: el };

  const pending = new Map<string, Array<{ ok: (s: string) => void; ng: (e: Error) => void }>>();
  const MetaOS = {
    fs: {
      read: (p: string) =>
        new Promise<string>((ok, ng) => {
          if (!pending.has(p)) pending.set(p, []);
          pending.get(p)!.push({ ok, ng });
        }),
    },
  };
  const MD = { escape: (s: unknown) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`) };
  const rendered: string[] = [];
  const saves: Array<{ path: string; text: string }> = [];
  let saveGate: Promise<void> | undefined;

  const api = new Function(
    'document',
    'MetaOS',
    'MD',
    'renderTree',
    'renderMarkdown',
    'saveContent',
    `${state}\n${flow}\n` +
      `return {
         openNote, setMode, savePolicy,
         paneFor: typeof paneFor === 'function' ? paneFor : undefined,
         rereadOnMount: typeof rereadOnMount === 'function' ? rereadOnMount : undefined,
         state: () => ({ currentPath, editorPath, dirty, fileContent, currentMode }),
         type: (text) => { document.getElementById('markdown-editor').value = text; fileContent = text; dirty = true; },
       };`,
  )(
    document,
    MetaOS,
    MD,
    () => {},
    (text: string) => {
      rendered.push(text);
      el('markdown-body').innerHTML = `<p>${text}</p>`;
    },
    () => {
      saves.push({ path: api.state().currentPath, text: api.state().fileContent });
      return saveGate;
    },
  );

  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  /** そのパスの、いちばん古い読みを済ませる */
  const settle = async (p: string, text: string) => {
    pending.get(p)!.shift()!.ok(text);
    await flush();
  };
  const fail = async (p: string, message: string) => {
    pending.get(p)!.shift()!.ng(new Error(message));
    await flush();
  };
  const pane = () => (el('markdown-editor-container').classList.contains('hidden') ? 'viewer' : 'editor');
  const viewerShown = () => !el('markdown-viewer').classList.contains('hidden');
  /** 保存が済むのを止めておく。返した関数を呼ぶと済む */
  const holdSaves = () => {
    let release!: () => void;
    saveGate = new Promise<void>((ok) => (release = ok));
    return release;
  };
  return { api, el, settle, fail, pane, viewerShown, rendered, saves, pending, flush, holdSaves };
}

describe('notes: a document that was not read is not treated as read (T-1430)', () => {
  it('a failed read does not become "loaded" by switching to edit', async () => {
    const t = boot();
    t.api.openNote('data/notes/a.md');
    await t.fail('data/notes/a.md', 'Failed to fetch missing content for data/notes/a.md');
    expect(t.el('markdown-body').innerHTML).toContain('Failed to load');

    t.api.setMode('edit');
    expect(t.pane()).toBe('viewer');
    expect(t.viewerShown()).toBe(true);
    expect(t.el('markdown-body').innerHTML).toContain('Failed to load');
    expect(t.api.state().editorPath).toBe(null);
    // 打鍵が在ったとしても、保存は成立しない
    expect(t.api.savePolicy({ ...t.api.state(), dirty: true })).toEqual({ save: false, why: 'editor-not-loaded' });
  });

  it('switching modes on an unread document neither shows nor adopts the previous document', async () => {
    const t = boot();
    t.api.openNote('data/notes/b.md');
    await t.settle('data/notes/b.md', 'B text');
    expect(t.api.state().editorPath).toBe('data/notes/b.md');

    t.api.openNote('data/notes/c.md');
    await t.fail('data/notes/c.md', 'no provider');
    const before = t.rendered.length;

    t.api.setMode('view');
    expect(t.rendered.length).toBe(before); // b の本文を c の題の下に描かない
    expect(t.el('markdown-body').innerHTML).toContain('Failed to load');

    t.api.setMode('edit');
    expect(t.pane()).toBe('viewer');
    expect(t.api.state().editorPath).toBe(null);
    expect(t.api.savePolicy({ ...t.api.state(), dirty: true }).save).toBe(false);
    expect(t.saves).toEqual([]);
  });

  it('in edit mode, the editor is hidden while the next document is being read and comes back with its text', async () => {
    const t = boot();
    t.api.openNote('data/notes/b.md');
    await t.settle('data/notes/b.md', 'B text');
    t.api.setMode('edit');
    expect(t.pane()).toBe('editor');
    expect(t.el('markdown-editor').value).toBe('B text');

    t.api.openNote('data/notes/c.md');
    expect(t.pane()).toBe('viewer'); // b の本文が入った編集欄を、c の題の下に出さない
    await t.settle('data/notes/c.md', 'C text');
    expect(t.pane()).toBe('editor');
    expect(t.el('markdown-editor').value).toBe('C text');
    expect(t.api.state().editorPath).toBe('data/notes/c.md');
    expect(t.api.state().currentMode).toBe('edit');
  });

  it('drops the result of an older open (another document)', async () => {
    for (const order of ['newer-first', 'older-first']) {
      const t = boot();
      t.api.openNote('data/notes/a.md');
      t.api.openNote('data/notes/b.md');
      if (order === 'newer-first') {
        await t.settle('data/notes/b.md', 'B text');
        await t.settle('data/notes/a.md', 'A text');
      } else {
        await t.settle('data/notes/a.md', 'A text');
        await t.settle('data/notes/b.md', 'B text');
      }
      const s = t.api.state();
      expect([order, s.currentPath, s.editorPath, s.fileContent]).toEqual([
        order,
        'data/notes/b.md',
        'data/notes/b.md',
        'B text',
      ]);
      expect(t.el('markdown-editor').value).toBe('B text');
      expect(t.rendered[t.rendered.length - 1]).toBe('B text');
    }
  });

  it('drops the failure of an older open', async () => {
    const t = boot();
    t.api.openNote('data/notes/a.md');
    t.api.openNote('data/notes/b.md');
    await t.settle('data/notes/b.md', 'B text');
    await t.fail('data/notes/a.md', 'gone');
    expect(t.el('markdown-body').innerHTML).not.toContain('Failed to load');
    expect(t.api.state().editorPath).toBe('data/notes/b.md');
  });

  it('the same document opened twice: only the newest read is applied', async () => {
    const t = boot();
    t.api.openNote('data/notes/a.md');
    t.api.openNote('data/notes/a.md');
    const [first, second] = t.pending.get('data/notes/a.md')!.splice(0, 2);
    second.ok('new text');
    await Promise.resolve();
    first.ok('old text');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(t.api.state().fileContent).toBe('new text');
    expect(t.el('markdown-editor').value).toBe('new text');
  });

  it('still saves an edited document when switching to view (T-0199)', async () => {
    const t = boot();
    t.api.openNote('data/notes/a.md');
    await t.settle('data/notes/a.md', 'A text');
    t.api.setMode('edit');
    t.api.type('A text, edited');
    t.api.setMode('view');
    expect(t.saves).toEqual([{ path: 'data/notes/a.md', text: 'A text, edited' }]);
    expect(t.rendered[t.rendered.length - 1]).toBe('A text, edited');
    expect(t.pane()).toBe('viewer');
  });

  it('escapes the error message', async () => {
    const t = boot();
    t.api.openNote('data/notes/<img src=x onerror=1>.md');
    await t.fail('data/notes/<img src=x onerror=1>.md', 'File not found: data/notes/<img src=x onerror=1>.md');
    expect(t.el('markdown-body').innerHTML).toContain('Failed to load');
    expect(t.el('markdown-body').innerHTML).not.toContain('<img');
  });
});

describe('notes: paneFor', () => {
  it('shows the editor only in edit mode and only when it holds the current document', () => {
    const { api } = boot();
    expect(api.paneFor).toBeTypeOf('function');
    const p = 'data/notes/a.md';
    expect(api.paneFor({ mode: 'edit', currentPath: p, editorPath: p })).toBe('editor');
    expect(api.paneFor({ mode: 'edit', currentPath: p, editorPath: null })).toBe('viewer');
    expect(api.paneFor({ mode: 'edit', currentPath: p, editorPath: 'data/notes/b.md' })).toBe('viewer');
    expect(api.paneFor({ mode: 'view', currentPath: p, editorPath: p })).toBe('viewer');
    expect(api.paneFor({ mode: 'edit', currentPath: null, editorPath: null })).toBe('viewer');
  });
});

describe('notes: rereadOnMount', () => {
  const mount = (path: unknown) => ({ type: 'MUTATE', path, changedProperties: ['isMountPoint'] });
  const unread = { currentPath: 'data/notes/a.md', editorPath: null };

  it('re-reads an unread document when a mount over it changes', () => {
    const { api } = boot();
    expect(api.rereadOnMount).toBeTypeOf('function');
    expect(api.rereadOnMount(mount(''), unread)).toBe(true); // 根のマウントは全部を覆う
    expect(api.rereadOnMount(mount('data'), unread)).toBe(true);
    expect(api.rereadOnMount(mount('data/notes'), unread)).toBe(true);
    expect(api.rereadOnMount(mount('data/notes/a.md'), unread)).toBe(true);
  });

  it('does nothing for a mount elsewhere, a read document, no document, or another kind of change', () => {
    const { api } = boot();
    expect(api.rereadOnMount).toBeTypeOf('function');
    expect(api.rereadOnMount(mount('data/no'), unread)).toBe(false); // 名前の頭が同じだけ
    expect(api.rereadOnMount(mount('local'), unread)).toBe(false);
    expect(api.rereadOnMount(mount(''), { currentPath: 'data/notes/a.md', editorPath: 'data/notes/a.md' })).toBe(false);
    expect(api.rereadOnMount(mount(''), { currentPath: null, editorPath: null })).toBe(false);
    expect(api.rereadOnMount({ type: 'MUTATE', path: 'data/notes/a.md', changedProperties: ['content'] }, unread)).toBe(
      false,
    );
    expect(api.rereadOnMount({ type: 'MUTATE', path: '' }, unread)).toBe(false);
    expect(api.rereadOnMount(mount(undefined), unread)).toBe(false);
    expect(api.rereadOnMount(undefined, unread)).toBe(false);
  });
});

describe('notes: an edit is saved before its document is left (T-1430)', () => {
  const A = 'data/notes/a.md';
  const B = 'data/notes/b.md';

  it('opening another document right after an edit saves the edit first, to the document it was made in', async () => {
    const t = boot();
    t.api.openNote(A);
    await t.settle(A, 'A text');
    t.api.setMode('edit');
    t.api.type('A text, edited');

    t.api.openNote(B);
    expect(t.saves).toEqual([{ path: A, text: 'A text, edited' }]);
    await t.flush();
    await t.settle(B, 'B text');
    expect(t.api.state().editorPath).toBe(B);
    expect(t.el('markdown-editor').value).toBe('B text');
    expect(t.saves.length).toBe(1);
  });

  it('reads the next document only after that save has settled', async () => {
    const t = boot();
    t.api.openNote(A);
    await t.settle(A, 'A text');
    t.api.setMode('edit');
    t.api.type('A text, edited');
    const release = t.holdSaves();

    t.api.openNote(A); // 同じ文書を開き直す: 書き終える前の中身を読まない
    await t.flush();
    expect(t.pending.get(A)!.length).toBe(0);
    release();
    await t.flush();
    expect(t.pending.get(A)!.length).toBe(1);
    await t.settle(A, 'A text, edited');
    expect(t.el('markdown-editor').value).toBe('A text, edited');
  });

  it('does not save when nothing was edited, or when the document was not read', async () => {
    const t = boot();
    t.api.openNote(A);
    await t.settle(A, 'A text');
    t.api.openNote(B);
    await t.fail(B, 'no provider');
    t.api.type('typed into nothing'); // 読めていない文書への打鍵は、編集ではない
    t.api.openNote(A);
    await t.flush();
    expect(t.saves).toEqual([]);
  });
});

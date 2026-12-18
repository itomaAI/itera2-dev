import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * src/core/vfs/VfsInitializerUnchanged.test.ts
 * 起動のたびの配信 — 中身が配信物と同じファイルは書き直さない（T-1443）
 *
 * 決まりは変わらない: system/（利用者が書く層を除く）は配信物が正で、起動のたびに配信物の中身に合わせる。
 * 合わせるために書くのは、いま在る中身が配信物と違うときと、読めないとき（実体が無い・壊れている）だけ。
 * system/upstream/ の写しも同じ判定。
 */

vi.mock('../../config/default_files', () => ({
  DEFAULT_FILES: {
    'system/': '',
    'system/lib/a.js': 'A1',
    'system/lib/b.js': 'B1',
    'system/config/pref.json': '{"x":1}',
  },
}));

import { VfsInitializer } from './VfsInitializer';

const DIST: Record<string, string> = {
  'system/lib/a.js': 'A1',
  'system/lib/b.js': 'B1',
  'system/config/pref.json': '{"x":1}',
};

/** 2 回目以降の起動の端末。files は「いま在る中身」。既定は、本体も upstream の写しも配信物と同じ */
function makeWorld(opts: { files?: Record<string, string>; unreadable?: string[] } = {}) {
  const dirs = new Set<string>(['system', 'system/lib', 'system/config', 'system/upstream']);
  const files = new Map<string, string>();
  for (const [path, content] of Object.entries(DIST)) {
    files.set(path, content);
    files.set(`system/upstream/${path}`, content);
  }
  for (const [path, content] of Object.entries(opts.files ?? {})) files.set(path, content);
  const unreadable = new Set(opts.unreadable ?? []);
  const writes: string[] = [];
  const vfs = {
    exists: (_p: unknown, path: string) => dirs.has(path) || files.has(path),
    mkdir: async (_p: unknown, path: string) => {
      dirs.add(path);
      return path;
    },
    readFile: async (_p: unknown, path: string) => {
      if (!files.has(path) || unreadable.has(path)) throw new Error(`Content not found in OPFS: ${path}`);
      return files.get(path)!;
    },
    writeFile: async (_p: unknown, path: string, content: string) => {
      writes.push(path);
      files.set(path, content);
      unreadable.delete(path);
    },
    setAclRecursive: async () => {},
  };
  const nodeStore = {
    getNode: (id: string) =>
      id.startsWith('f:') ? { kind: 'file' } : id.startsWith('d:') ? { kind: 'directory' } : undefined,
  };
  const pathResolver = {
    getIdByPath: (path: string) => (files.has(path) ? `f:${path}` : dirs.has(path) ? `d:${path}` : undefined),
  };
  const initializer = new VfsInitializer(vfs as never, nodeStore as never, pathResolver as never);
  return { initializer, files, writes };
}

describe('VfsInitializer.initialize — 中身が同じなら書かない', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('配信物と同じ中身のファイルは、1 つも書かない', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld();
    await w.initializer.initialize();

    expect(w.writes).toEqual([]);
    expect(w.initializer.failures).toEqual([]);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('[VfsInitializer] System is up to date.');
  });

  it('中身が違うファイルだけを書き、配信物の中身にする', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld({ files: { 'system/lib/a.js': 'edited by someone' } });
    await w.initializer.initialize();

    expect(w.writes).toEqual(['system/lib/a.js']);
    expect(w.files.get('system/lib/a.js')).toBe('A1');
    expect(log.mock.calls.map((c) => String(c[0]))).toContain(
      '[VfsInitializer] System reconciliation complete. Deployed: 0, Updated: 1',
    );
  });

  it('読めないファイル（実体が無い）は書く', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld({ unreadable: ['system/lib/b.js'] });
    await w.initializer.initialize();

    expect(w.writes).toEqual(['system/lib/b.js']);
    expect(w.files.get('system/lib/b.js')).toBe('B1');
  });

  it('system/upstream/ の写しも同じ判定: 違う写し・読めない写しだけを書く', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld({
      files: { 'system/upstream/system/lib/a.js': 'old release' },
      unreadable: ['system/upstream/system/config/pref.json'],
    });
    await w.initializer.initialize();

    expect([...w.writes].sort()).toEqual([
      'system/upstream/system/config/pref.json',
      'system/upstream/system/lib/a.js',
    ]);
    expect(w.files.get('system/upstream/system/lib/a.js')).toBe('A1');
  });

  it('利用者が書く層（system/config）は、配信物と違っていても書かない', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld({ files: { 'system/config/pref.json': '{"x":2}' } });
    await w.initializer.initialize();

    expect(w.writes).not.toContain('system/config/pref.json');
    expect(w.files.get('system/config/pref.json')).toBe('{"x":2}');
  });

  it('autoUpdateSystemFiles が false なら、配信物と違っていても書かない', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = makeWorld({
      files: {
        'system/config/preferences.json': '{"autoUpdateSystemFiles": false}',
        'system/lib/a.js': 'edited by someone',
      },
    });
    await w.initializer.initialize();

    expect(w.writes).not.toContain('system/lib/a.js');
    expect(w.files.get('system/lib/a.js')).toBe('edited by someone');
  });
});

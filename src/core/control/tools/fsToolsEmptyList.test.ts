/**
 * src/core/control/tools/fsToolsEmptyList.test.ts
 * list_files は、並べるものが無いとき空文字を返さず、無いと文で返す（T-1392）
 *
 * 空文字の結果は投影で <tool_output> に組まれず、モデルには道具の結果が返らなかったように見えていた。
 * 本物の VfsService（listTestKit）で固定する。
 */

import { describe, it, expect } from 'vitest';
import { registerFSTools } from './fs_tools';
import { buildVfs, type Spec } from '../../vfs/listTestKit';

/* eslint-disable @typescript-eslint/no-explicit-any */
function tools() {
  const defs: Record<string, any> = {};
  const registry: any = { registerSystemTool: (_a: string, _b: string, def: any) => (defs[def.name] = def) };
  registerFSTools(registry);
  return defs;
}

const AGENT = { principal: { type: 'agent' as const, id: 'Itera_AI' }, origin: 'root' };
const ctx = (entries: Record<string, Spec>) => ({ fs: buildVfs(entries).vfs.as(AGENT) }) as any;

const TREE: Record<string, Spec> = {
  'data/empty': { kind: 'directory' },
  'data/dotonly/.keep': {},
  'data/flagonly/x.md': { hidden: true },
  'data/full/a.md': {},
};

const HINT = ' Hidden entries are not listed; pass show_hidden="true" to include them.';

describe('list_files: 並べるものが無いとき', () => {
  it('空のディレクトリ: 素・detail・recursive のどれでも同じ文', async () => {
    for (const extra of [{}, { detail: 'true' }, { recursive: 'true' }, { detail: 'true', recursive: 'true' }]) {
      const res = await tools().list_files.impl({ path: 'data/empty', ...extra }, ctx(TREE));
      expect(res.log).toBe(`(empty) "data/empty" has no entries to list.${HINT}`);
      expect(res.ui).toBe('📂 Listed 0 files');
    }
  });

  it('隠しの項目しか無い: 既定では無いと返し、隠しを並べていないことを添える。show_hidden なら並ぶ', async () => {
    for (const dir of ['data/dotonly', 'data/flagonly']) {
      const res = await tools().list_files.impl({ path: dir }, ctx(TREE));
      expect(res.log).toBe(`(empty) "${dir}" has no entries to list.${HINT}`);
    }
    const shown = await tools().list_files.impl({ path: 'data/dotonly', show_hidden: 'true' }, ctx(TREE));
    expect(shown.log).toBe('data/dotonly/.keep');
  });

  it('show_hidden でも空なら、隠しの一言は付けない', async () => {
    const res = await tools().list_files.impl({ path: 'data/empty', show_hidden: 'true' }, ctx(TREE));
    expect(res.log).toBe('(empty) "data/empty" has no entries to list.');
  });

  it('根が空', async () => {
    const res = await tools().list_files.impl({}, ctx({}));
    expect(res.log).toBe(`(empty) The VFS root has no entries to list.${HINT}`);
  });

  it('並べるものが在るときの文面は変わらない', async () => {
    const res = await tools().list_files.impl({ path: 'data/full' }, ctx(TREE));
    expect(res.log).toBe('data/full/a.md');
    expect(res.ui).toBe('📂 Listed 1 files');
  });
});

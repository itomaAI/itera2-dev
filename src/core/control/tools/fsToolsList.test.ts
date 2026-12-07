/**
 * src/core/control/tools/fsToolsList.test.ts
 * list_files の文面を、本物の VfsService で固定する（T-1389）
 *
 * 列挙の作りを変えても、同じ入力に同じ文面を返すこと。偽の fs（fsToolsStub.test.ts）では並び・隠し・権限が見えないので、
 * ここは IndexedDB の無い索引で起こした本物を、取っ手（VfsService.as）越しに呼ぶ。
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

function ctx(entries: Record<string, Spec>) {
  const { vfs } = buildVfs(entries);
  return { fs: vfs.as(AGENT) } as any;
}

const TREE: Record<string, Spec> = {
  'data/B.md': {},
  'data/a.md': { meta: { syncState: 'stub' } },
  'data/sub/big.bin': { meta: { size: 5000 } },
  'data/.git/config': {},
  'data/flagged.md': { hidden: true },
  'data/locked': { kind: 'directory', closed: true },
  'data/locked/x.md': {},
  'data/日本.md': { meta: { updatedAt: Date.UTC(2026, 11, 7, 2, 3, 4) } },
};

describe('list_files: 文面', () => {
  it('detail なし・隠しなし（既定）', async () => {
    const res = await tools().list_files.impl({ path: 'data' }, ctx(TREE));
    expect(res.log).toBe(['data/a.md', 'data/B.md', 'data/sub', 'data/日本.md'].join('\n'));
    expect(res.ui).toBe('📂 Listed 4 files');
  });

  it('recursive・show_hidden', async () => {
    const res = await tools().list_files.impl({ path: 'data', recursive: 'true', show_hidden: 'true' }, ctx(TREE));
    expect(res.log).toBe(
      ['data/.git', 'data/.git/config', 'data/a.md', 'data/B.md', 'data/sub', 'data/sub/big.bin', 'data/日本.md'].join(
        '\n',
      ),
    );
  });

  it('detail の行（大きさ・日付・stub・[DIR]）', async () => {
    const res = await tools().list_files.impl({ path: 'data', recursive: 'true', detail: 'true' }, ctx(TREE));
    const lines = res.log.split('\n');
    expect(lines.length).toBe(5);
    expect(lines[0]).toMatch(/^       data\/a\.md {32}\| +\d+ B \| 1970-01-01 00:00:02 \| stub$/);
    expect(lines[2]).toMatch(/^\[DIR\]  data\/sub {33}\| {8}0 B \| /);
    expect(lines[3]).toContain('data/sub/big.bin');
    expect(lines[3]).toContain('    4.9 KB |');
    expect(lines[4]).toContain('| 2026-12-07 02:03:04');
    expect(res.ui).toBe('📂 Listed 5 files');
  });

  it('100 件を超えると先頭 100 件と残りの数', async () => {
    const entries: Record<string, Spec> = {};
    for (let i = 0; i < 130; i++) entries[`many/f${i}.txt`] = {};
    const res = await tools().list_files.impl({ path: 'many' }, ctx(entries));
    const lines = res.log.split('\n');
    expect(lines.length).toBe(101);
    expect(lines[100]).toBe('... (30 more files)');
    const all = Object.keys(entries).sort((a, b) => a.localeCompare(b));
    expect(lines.slice(0, 100)).toEqual(all.slice(0, 100));
    expect(res.ui).toBe('📂 Listed 130 files');
  });

  it('ファイルを指す・detail', async () => {
    const res = await tools().list_files.impl({ path: 'data/a.md', detail: 'true' }, ctx(TREE));
    expect(res.log).toMatch(/^       data\/a\.md .* \| stub$/);
  });

  it('無いパスは投げる（ENOENT）', async () => {
    await expect(tools().list_files.impl({ path: 'nope' }, ctx(TREE))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

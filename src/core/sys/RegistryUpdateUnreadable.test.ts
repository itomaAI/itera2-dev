import { describe, it, expect } from 'vitest';
import { AppRegistry } from './AppRegistry';
import { VfsEventBus } from '../vfs/VfsEventBus';

/**
 * updateEntry は、書き先の層を読めなかったら書かない（T-1432）。
 *
 * 書き先の層（利用者の登録簿）は同期の下に在りうる。中身が手元に無く、取り寄せられなかった（担当のプロバイダがまだ居ない など）
 * とき、読みは失敗する。それを「無い」として空から作り直すと、そこに在った利用者の項目を、更新した 1 項目だけの物で
 * 置き換えてしまい、同期の下ならそれが広がる。「読めない」を「無い」にしない: 何も書かずに失敗を返す。
 *
 * 層が無いときは空から作る・中身が壊れている（JSON として読めない）ときは作り直す、は前からの決めのまま
 * （RegistryLayers.test.ts）。
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

function makeVfs(files: Record<string, string>) {
  const state = { unreadable: new Set<string>(), writes: [] as string[] };
  const vfs = {
    exists: (_p: any, path: string) => path in files,
    readFile: async (_p: any, path: string) => {
      if (state.unreadable.has(path)) {
        throw Object.assign(
          new Error(`Failed to fetch missing content for ${path}: the contents are not on this device.`),
          { code: 'ESTUB' },
        );
      }
      return files[path];
    },
    writeFile: async (_p: any, path: string, content: string) => {
      state.writes.push(path);
      files[path] = content;
    },
  } as any;
  return { vfs, state };
}

const SYS = 'system/registry';
const USR = 'user/registry';
const LAYERS = [SYS, USR];
const USER_SERVICES = `${USR}/services.json`;

const files = (): Record<string, string> => ({
  [`${SYS}/services.json`]: JSON.stringify([{ id: 'a', name: 'A', path: 'system/services/a.html', autoStart: true }]),
  [USER_SERVICES]: JSON.stringify([
    { id: 'a', autoStart: false },
    { id: 'mine', name: 'Mine', path: 'user/services/mine.html', autoStart: true },
  ]),
});

describe('AppRegistry.updateEntry: 書き先の層を読めなかったら書かない', () => {
  it('在るのに読めないときは、何も書かずに失敗を返す（利用者の登録簿を 1 項目だけの物で置き換えない）', async () => {
    const f = files();
    const before = f[USER_SERVICES];
    const { vfs, state } = makeVfs(f);
    state.unreadable.add(USER_SERVICES);
    const reg = new AppRegistry(vfs, new VfsEventBus(), LAYERS);
    await reg.loadAll();
    // 読めなかった層は飛ばされている（配信の値のまま）
    expect(reg.getService('a')?.autoStart).toBe(true);
    expect(reg.getService('mine')).toBeUndefined();

    const err: any = await reg.updateEntry('services', 'a', { autoStart: false }).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain(USER_SERVICES);
    expect(String(err.message)).toContain('nothing was written');
    // もとの失敗の理由と符号を落とさない（呼び手が「中身が手元に無い」を見分けられる）
    expect(String(err.message)).toContain('the contents are not on this device');
    expect(err.code).toBe('ESTUB');

    expect(state.writes).toEqual([]);
    expect(f[USER_SERVICES]).toBe(before);
    expect(reg.getService('a')?.autoStart).toBe(true);
  });

  it('読めるようになった後は、ほかの項目を保ったまま書ける', async () => {
    const f = files();
    const { vfs, state } = makeVfs(f);
    state.unreadable.add(USER_SERVICES);
    const reg = new AppRegistry(vfs, new VfsEventBus(), LAYERS);
    await reg.loadAll();
    await expect(reg.updateEntry('services', 'mine', { autoStart: false })).rejects.toThrow();

    state.unreadable.clear();
    const updated = await reg.updateEntry('services', 'mine', { autoStart: false });
    expect(updated?.autoStart).toBe(false);
    expect(JSON.parse(f[USER_SERVICES])).toEqual([
      { id: 'a', autoStart: false },
      { id: 'mine', name: 'Mine', path: 'user/services/mine.html', autoStart: false },
    ]);
  });

  it('層が無いときは空から作る・中身が壊れているときは作り直す（前と同じ）', async () => {
    const missing = files();
    delete missing[USER_SERVICES];
    const a = makeVfs(missing);
    const regA = new AppRegistry(a.vfs, new VfsEventBus(), LAYERS);
    await regA.loadAll();
    await regA.updateEntry('services', 'a', { autoStart: false });
    expect(JSON.parse(missing[USER_SERVICES])).toEqual([{ id: 'a', autoStart: false }]);

    const broken = files();
    broken[USER_SERVICES] = '{ 壊れている';
    const b = makeVfs(broken);
    const regB = new AppRegistry(b.vfs, new VfsEventBus(), LAYERS);
    await regB.loadAll();
    await regB.updateEntry('services', 'a', { autoStart: false });
    expect(JSON.parse(broken[USER_SERVICES])).toEqual([{ id: 'a', autoStart: false }]);
  });
});

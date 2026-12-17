import { describe, it, expect } from 'vitest';
import { ConfigManager } from './ConfigManager';
import { AppRegistry } from './AppRegistry';
import { FileAssociationResolver } from './FileAssociationResolver';
import { VfsEventBus } from '../vfs/VfsEventBus';
import { isMountChangeOver } from '../vfs/ProviderManager';

/**
 * 起動のときに読む層は、プロバイダが名乗ったら読み直す（T-1432）。
 *
 * 同期の下のファイルは、担当のプロバイダが居ないと取り寄せられない（中身が手元に無いファイルの読みは ESTUB で失敗する）。
 * 起動のとき、ホストは同期のプロバイダが名乗る前に設定・登録簿の層を読む。そこで読めなかった層は飛ばされ、
 * 誰も読み直さなければ、その起動の間ずっと「無いもの」のままになる。
 *
 * 核は何も覚えない（失敗は失敗のまま返す）。読み手が、前から在る「マウント表が変わった」の知らせで読み直す。
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/** `synced` が真のパスは、プロバイダが居ない間は読めない */
function makeVfs(files: Record<string, string>, synced: (path: string) => boolean) {
  const state = { provider: false, reads: [] as string[] };
  const vfs = {
    exists: (_p: any, path: string) => path in files,
    readFile: async (_p: any, path: string) => {
      state.reads.push(path);
      if (synced(path) && !state.provider) {
        throw Object.assign(
          new Error(`Failed to fetch missing content for ${path}: the contents are not on this device.`),
          { code: 'ESTUB' },
        );
      }
      return files[path];
    },
    writeFile: async (_p: any, path: string, content: string) => {
      files[path] = content;
    },
  } as any;
  return { vfs, state };
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

/** プロバイダが名乗った・外れたときに核が出す知らせ（ProviderManager の _notifyMountChange と同じ形） */
async function mountChanged(bus: VfsEventBus, mountPath: string) {
  bus.publish({
    type: 'MUTATE',
    nodeId: 'dummy_mount',
    node: null,
    path: mountPath,
    changedProperties: ['isMountPoint'],
    sourcePrincipal: { type: 'system', id: 'kernel' },
    origin: 'kernel',
  } as any);
  bus.flushNow();
  await settle();
}

const underUser = (path: string) => path.startsWith('user/');

/** マウント表の変更の知らせ（mountChanged が出す物と同じ形）。判定を直に試すために使う */
const mountEvent = (mountPath: string) =>
  ({
    type: 'MUTATE',
    nodeId: 'dummy_mount',
    node: null,
    path: mountPath,
    changedProperties: ['isMountPoint'],
    sourcePrincipal: { type: 'system', id: 'kernel' },
    origin: 'kernel',
  }) as any;

// 判定そのものを直に試す（ミャク楽の試験を持ってきた・T-1439）。読み手は層の置き場（ディレクトリ）を渡す
describe('isMountChangeOver', () => {
  const PATHS = ['user/registry', 'system/registry'];

  it('マウント表の変更で、パスのどれかがそのマウントの下に在るときだけ真（根・親・そのもの）', () => {
    for (const [mount, over] of [
      ['', true],
      ['user', true],
      ['user/registry', true],
      ['system', true],
      ['other', false],
      ['use', false],
      ['user/registry/apps.json', false],
      ['user/data', false],
    ] as Array<[string, boolean]>) {
      expect(isMountChangeOver(mountEvent(mount), PATHS), `mount '${mount}'`).toBe(over);
    }
  });

  it('マウント表の変更でない知らせ（ファイルが書かれた など）は偽', () => {
    expect(isMountChangeOver({ path: 'user', changedProperties: ['content'] } as any, PATHS)).toBe(false);
    expect(isMountChangeOver({ path: '', changedProperties: undefined } as any, PATHS)).toBe(false);
  });
});

describe('ConfigManager: プロバイダが名乗ったら、その下の層を読み直す', () => {
  const files = () => ({
    'system/config/preferences.json': JSON.stringify({ username: 'Distributed', agentName: 'Itera' }),
    'user/config/preferences.json': JSON.stringify({ username: 'Ryutaro' }),
  });
  const LAYERS = ['system/config', 'user/config'];

  it('起動のときに読めなかった利用者の層が、名乗った後に効く。変わった分類だけ知らせる', async () => {
    const bus = new VfsEventBus();
    const { vfs, state } = makeVfs(files(), underUser);
    const cm = new ConfigManager(vfs, bus, LAYERS);
    await cm.loadAll();
    expect(cm.get('preferences').username).toBe('Distributed');

    const notified: string[][] = [];
    cm.onUpdate((_config, changed) => notified.push([...changed].sort()));

    state.provider = true;
    await mountChanged(bus, '');
    expect(cm.get('preferences').username).toBe('Ryutaro');
    expect(cm.get('preferences').agentName).toBe('Itera');
    expect(notified).toEqual([['preferences']]);
  });

  it('層がその下に在るマウントだけ（根・層の親・層そのもの）。関係の無い場所・名前の頭が同じだけの場所では読み直さない', async () => {
    for (const [mount, reread] of [
      ['', true],
      ['user', true],
      ['user/config', true],
      ['other', false],
      ['use', false],
      ['user/config/sub', false],
      ['user/data', false],
    ] as Array<[string, boolean]>) {
      const bus = new VfsEventBus();
      const { vfs, state } = makeVfs(files(), underUser);
      const cm = new ConfigManager(vfs, bus, LAYERS);
      await cm.loadAll();
      const before = state.reads.length;
      state.provider = true;
      await mountChanged(bus, mount);
      expect(state.reads.length > before, `mount '${mount}'`).toBe(reread);
      expect(cm.get('preferences').username, `mount '${mount}'`).toBe(reread ? 'Ryutaro' : 'Distributed');
    }
  });

  it('値が変わらなければ知らせない（層は前から読めていた）', async () => {
    const bus = new VfsEventBus();
    const { vfs } = makeVfs(files(), () => false);
    const cm = new ConfigManager(vfs, bus, LAYERS);
    await cm.loadAll();
    let calls = 0;
    cm.onUpdate(() => calls++);
    await mountChanged(bus, '');
    expect(cm.get('preferences').username).toBe('Ryutaro');
    expect(calls).toBe(0);
  });
});

describe('AppRegistry・FileAssociationResolver: プロバイダが名乗ったら、その下の層を読み直す', () => {
  const LAYERS = ['system/registry', 'user/registry'];
  const files = () => ({
    'system/registry/apps.json': JSON.stringify([
      { id: 'notes', name: 'Notes', icon: '📝', path: 'system/apps/notes.html' },
    ]),
    'user/registry/apps.json': JSON.stringify([{ id: 'mine', name: 'Mine', icon: '⭐', path: 'user/apps/mine.html' }]),
    'system/registry/associations.json': JSON.stringify({ extensions: { md: 'notes' } }),
    'user/registry/associations.json': JSON.stringify({ extensions: { md: 'mine' } }),
  });

  it('登録簿: 利用者の層のアプリが、名乗った後に出る。変わったことを知らせる', async () => {
    const bus = new VfsEventBus();
    const { vfs, state } = makeVfs(files(), underUser);
    const reg = new AppRegistry(vfs, bus, LAYERS);
    await reg.loadAll();
    expect(reg.getAllApps().map((a) => a.id)).toEqual(['notes']);
    let changes = 0;
    reg.onChange(() => changes++);

    await mountChanged(bus, 'other');
    expect(reg.getAllApps().map((a) => a.id)).toEqual(['notes']);

    state.provider = true;
    await mountChanged(bus, '');
    expect(
      reg
        .getAllApps()
        .map((a) => a.id)
        .sort(),
    ).toEqual(['mine', 'notes']);
    expect(changes).toBe(1);
  });

  it('関連付け: 利用者の層の関連付けが、名乗った後に効く', async () => {
    const bus = new VfsEventBus();
    const { vfs, state } = makeVfs(files(), underUser);
    const reg = new AppRegistry(vfs, bus, LAYERS);
    await reg.loadAll();
    const assoc = new FileAssociationResolver(vfs, reg, bus, LAYERS);
    await assoc.loadAssociations();
    expect(assoc.getAssociations().extensions.md).toBe('notes');

    state.provider = true;
    await mountChanged(bus, 'user');
    expect(assoc.getAssociations().extensions.md).toBe('mine');
  });
});

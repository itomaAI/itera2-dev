import { describe, it, expect } from 'vitest';
import { ConfigManager } from './ConfigManager';
import { VfsEventBus } from '../vfs/VfsEventBus';

/**
 * update は、書く前に書き先の層を読み直す。読めなかったら書かない（T-1432 の確認事項 (10)・山内さんの決め (a)）。
 *
 * 前は、控え（起動のときに層を重ねた値）に更新を重ねて、書き先の層を書き直していた。書き先の層が読めなかった起動
 * （層は同期の下に在りうる: 中身が手元に無く、担当のプロバイダがまだ居ない）では、控えにその層の値が入っていないので、
 * そこへ update が来ると、層に在った利用者の設定を「更新した項目だけ」の物で置き換えてしまう（同期の下なら、それが広がる）。
 *
 *   - 書き先の層が在るのに読めない → 何も書かずに失敗を返す（控えも変えない・知らせない）
 *   - 読めた → 読んだ値に更新を重ねて書く（控えが古くても、層に在ったほかの設定を保つ）
 *   - 同じ分類への update は 1 つずつ（読んで書く間に、別の update が割り込まない）
 *   - 層が無い → 作る／中身が壊れている → 作り直す、は前のまま
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeVfs(files: Record<string, string>) {
  const state = { unreadable: new Set<string>(), writes: [] as string[], slow: false };
  const vfs = {
    exists: (_p: any, path: string) => path in files,
    readFile: async (_p: any, path: string) => {
      if (state.slow) await tick();
      if (state.unreadable.has(path)) {
        throw Object.assign(
          new Error(`Failed to fetch missing content for ${path}: the contents are not on this device.`),
          { code: 'ESTUB' },
        );
      }
      return files[path];
    },
    writeFile: async (_p: any, path: string, content: string) => {
      if (state.slow) await tick();
      state.writes.push(path);
      files[path] = content;
    },
  } as any;
  return { vfs, state };
}

const SYS = 'system/config';
const USR = 'user/config';
const LAYERS = [SYS, USR];
const SYS_PREFS = `${SYS}/preferences.json`;
const USER_PREFS = `${USR}/preferences.json`;

const files = (): Record<string, string> => ({
  [SYS_PREFS]: JSON.stringify({ username: 'Distributed', agentName: 'Itera' }),
  [USER_PREFS]: JSON.stringify({ username: 'Ryutaro', language: 'Japanese' }),
});

describe('ConfigManager.update: 書き先の層を読み直してから書く。読めなかったら書かない', () => {
  it('在るのに読めないときは、何も書かずに失敗を返す。控えも変えず、知らせない', async () => {
    const f = files();
    const before = f[USER_PREFS];
    const { vfs, state } = makeVfs(f);
    state.unreadable.add(USER_PREFS);
    const cm = new ConfigManager(vfs, new VfsEventBus(), LAYERS);
    await cm.loadAll();
    // 読めなかった層は飛ばされている（配信の値のまま）
    expect(cm.get('preferences').username).toBe('Distributed');
    let notified = 0;
    cm.onUpdate(() => notified++);

    const err: any = await cm.update('preferences', { agentName: 'X' }).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain(USER_PREFS);
    expect(String(err.message)).toContain('nothing was written');
    expect(String(err.message)).toContain('the contents are not on this device');
    expect(err.code).toBe('ESTUB');

    expect(state.writes).toEqual([]);
    expect(f[USER_PREFS]).toBe(before);
    expect(cm.get('preferences').agentName).toBe('Itera');
    expect(notified).toBe(0);
  });

  it('読めるようになった後は、控えが古いままでも、層に在ったほかの設定を保つ', async () => {
    const f = files();
    const { vfs, state } = makeVfs(f);
    state.unreadable.add(USER_PREFS);
    const cm = new ConfigManager(vfs, new VfsEventBus(), LAYERS);
    await cm.loadAll();
    const notified: string[][] = [];
    cm.onUpdate((_config: any, changed: any) => notified.push([...changed].sort()));

    // 読めるようになった（読み直しの知らせは来ていない ＝ 控えは「層を飛ばした」値のまま）
    state.unreadable.clear();
    await cm.update('preferences', { agentName: 'X' });

    expect(JSON.parse(f[USER_PREFS])).toEqual({ username: 'Ryutaro', language: 'Japanese', agentName: 'X' });
    expect(cm.get('preferences').username).toBe('Ryutaro');
    expect(cm.get('preferences').language).toBe('Japanese');
    expect(cm.get('preferences').agentName).toBe('X');
    expect(notified).toEqual([['preferences']]);
  });

  it('同じ分類への同時の update は、両方とも残る', async () => {
    const f = files();
    const { vfs, state } = makeVfs(f);
    const cm = new ConfigManager(vfs, new VfsEventBus(), LAYERS);
    await cm.loadAll();
    state.slow = true;
    await Promise.all([cm.update('preferences', { username: 'A' }), cm.update('preferences', { agentName: 'B' })]);
    expect(JSON.parse(f[USER_PREFS])).toEqual({ username: 'A', language: 'Japanese', agentName: 'B' });
    expect(cm.get('preferences').username).toBe('A');
    expect(cm.get('preferences').agentName).toBe('B');
  });

  it('前の update が失敗しても、次の update は進む', async () => {
    const f = files();
    const { vfs, state } = makeVfs(f);
    const cm = new ConfigManager(vfs, new VfsEventBus(), LAYERS);
    await cm.loadAll();
    state.unreadable.add(USER_PREFS);
    const first = cm.update('preferences', { username: 'A' }).then(
      () => 'ok',
      () => 'failed',
    );
    await tick();
    state.unreadable.clear();
    const second = cm.update('preferences', { agentName: 'B' });
    expect(await first).toBe('failed');
    await second;
    expect(JSON.parse(f[USER_PREFS])).toEqual({ username: 'Ryutaro', language: 'Japanese', agentName: 'B' });
  });

  it('層が無いときは作る・中身が壊れているときは作り直す（前と同じ）', async () => {
    const missing = files();
    delete missing[USER_PREFS];
    const a = makeVfs(missing);
    const cmA = new ConfigManager(a.vfs, new VfsEventBus(), LAYERS);
    await cmA.loadAll();
    await cmA.update('preferences', { username: 'Ryutaro' });
    expect(JSON.parse(missing[USER_PREFS])).toEqual({ username: 'Ryutaro' });

    const broken = files();
    broken[USER_PREFS] = '{ 壊れている';
    const b = makeVfs(broken);
    const cmB = new ConfigManager(b.vfs, new VfsEventBus(), LAYERS);
    await cmB.loadAll();
    await cmB.update('preferences', { username: 'Ryutaro' });
    expect(JSON.parse(broken[USER_PREFS])).toEqual({ username: 'Ryutaro' });
  });

  it('層が 1 つの配布物でも同じ（読めなければ書かない）', async () => {
    const f = { [SYS_PREFS]: JSON.stringify({ username: 'Ryutaro', language: 'Japanese' }) };
    const before = f[SYS_PREFS];
    const { vfs, state } = makeVfs(f);
    state.unreadable.add(SYS_PREFS);
    const cm = new ConfigManager(vfs, new VfsEventBus(), [SYS]);
    await cm.loadAll();
    await expect(cm.update('preferences', { agentName: 'X' })).rejects.toThrow(/nothing was written/);
    expect(state.writes).toEqual([]);
    expect(f[SYS_PREFS]).toBe(before);
  });
});

/**
 * tests/guest/stdUpdateJson.test.ts
 * std.js の App.FS.updateJson（T-1435）: JSON のファイルを「読んで → 直して → 書く」。MetaOS.fs.update の JSON 版。
 *
 * 守りたいこと（手引き「読んで書く対は、ほかの書き手が居るなら update を使う」と、
 * 「読めなかった物を、無かったことにしない」から導かれること）:
 *   - 既定値から始めるのは、ファイルが無い（ENOENT）ときだけ。そのときは「まだ無いこと」を条件に作る
 *   - 読めなかった（中身がこの端末に無く取り寄せられない・JSON として壊れている、など）ときは投げる。何も書かない
 *     （既定値から始めて書くと、そのファイルは「既定値 ＋ 今回の変更」だけになる）
 *   - 読んでから書くまでに誰かが書いていたら、読み直して当て直す（どちらの変更も残る）
 *   - readJson の約束（どの失敗でも既定値）は、この直しでは変えていない
 *
 * 実装はコピーしない（README）。std.js をそのまま読み込み、偽の MetaOS.fs（版・ENOENT・ESTUB・ESTALE を持つ）の上で動かす。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(__dirname, '../../vfs_root/system/core/std.js'), 'utf-8');

type Entry = { content: string; version: number; stub?: boolean; broken?: string };

function boot(initial: Record<string, Entry | string> = {}) {
  const files = new Map<string, Entry>();
  for (const [p, v] of Object.entries(initial))
    files.set(p, typeof v === 'string' ? { content: v, version: 1 } : { ...v });
  const writes: Array<{ path: string; content: string; opts: any }> = [];
  const reads: string[] = [];
  const hooks: { beforeWrite?: (path: string) => void } = {};
  const fail = (code: string | null, message: string) => Object.assign(new Error(message), code ? { code } : {});
  const fs = {
    read: async (path: string, opts: any = {}) => {
      reads.push(path);
      const f = files.get(path);
      if (!f) throw fail('ENOENT', `File not found: ${path}`);
      if (f.stub)
        throw fail('ESTUB', `Failed to fetch missing content for ${path}: the contents are not on this device.`);
      if (f.broken) throw fail(null, f.broken);
      return opts.withVersion ? { content: f.content, version: f.version } : f.content;
    },
    write: async (path: string, content: string, opts: any = {}) => {
      const hook = hooks.beforeWrite;
      if (hook) hook(path);
      const f = files.get(path);
      const current = f ? f.version : 0;
      if (opts.ifVersion !== undefined && opts.ifVersion !== current)
        throw fail(
          'ESTALE',
          `Stale write to ${path}: expected version ${opts.ifVersion} but the file is at version ${current}.`,
        );
      if (f && !opts.overwrite) throw fail('EEXIST', `File already exists at ${path}.`);
      files.set(path, { content, version: current + 1 });
      writes.push({ path, content, opts });
      return `Wrote ${path}`;
    },
  };
  const win: any = { MetaOS: { fs } };
  new Function('window', SRC)(win);
  const json = (p: string) => JSON.parse(files.get(p)!.content);
  return { App: win.App, files, writes, reads, hooks, json };
}

const P = 'data/apps/x/2026-12.json';

describe('App.FS.updateJson', () => {
  it('exists', () => {
    expect(typeof boot().App.FS.updateJson).toBe('function');
  });

  it('missing file: starts from the default and creates it on the condition that it does not exist yet', async () => {
    const t = boot();
    const r = await t.App.FS.updateJson(P, (list: any[]) => [...list, { id: 'a' }], []);
    expect(t.json(P)).toEqual([{ id: 'a' }]);
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0].opts.ifVersion).toBe(0);
    expect(r.written).toBe(true);
    expect(r.version).toBe(1);
    expect(r.value).toEqual([{ id: 'a' }]);
  });

  it('existing file: applies the updater to what is there and writes against the version it read', async () => {
    const t = boot({ [P]: { content: JSON.stringify([{ id: 'r1' }, { id: 'r2' }]), version: 7 } });
    const r = await t.App.FS.updateJson(P, (list: any[]) => [...list, { id: 'a' }], []);
    expect(t.json(P)).toEqual([{ id: 'r1' }, { id: 'r2' }, { id: 'a' }]);
    expect(t.writes[0].opts.ifVersion).toBe(7);
    expect(t.writes[0].opts.overwrite).toBe(true);
    expect(r.version).toBe(8);
  });

  it('a stub whose contents cannot be fetched (ESTUB): throws, the updater is not called, nothing is written', async () => {
    const t = boot({ [P]: { content: '', version: 1, stub: true } });
    let called = 0;
    const err = await t.App.FS.updateJson(P, (list: any[]) => (called++, [...list, { id: 'a' }]), []).then(
      () => null,
      (e: any) => e,
    );
    expect(err).toBeTruthy();
    expect(err.code).toBe('ESTUB');
    expect(called).toBe(0);
    expect(t.writes).toHaveLength(0);
    expect(t.files.get(P)!.stub).toBe(true);
  });

  it('any other read failure (no code): throws, nothing is written', async () => {
    const t = boot({ [P]: { content: '', version: 3, broken: 'Content not found in OPFS: abc@3' } });
    let called = 0;
    await expect(t.App.FS.updateJson(P, (list: any[]) => (called++, list), [])).rejects.toThrow(/Content not found/);
    expect(called).toBe(0);
    expect(t.writes).toHaveLength(0);
  });

  it('a file that is not valid JSON: throws (naming the path), the updater is not called, the text stays', async () => {
    const before = '[{"id":"k1","title":"kept"},';
    const t = boot({ [P]: before });
    let called = 0;
    const err = await t.App.FS.updateJson(P, (list: any[]) => (called++, [...list, { id: 'a' }]), []).then(
      () => null,
      (e: any) => e,
    );
    expect(err).toBeTruthy();
    expect(String(err.message)).toContain(P);
    expect(called).toBe(0);
    expect(t.writes).toHaveLength(0);
    expect(t.files.get(P)!.content).toBe(before);
  });

  it('updater returns null / undefined: nothing is written, the current value comes back', async () => {
    const t = boot({ [P]: JSON.stringify([{ id: 'r1' }]) });
    const r1 = await t.App.FS.updateJson(P, () => null, []);
    const r2 = await t.App.FS.updateJson(P, () => undefined, []);
    expect(t.writes).toHaveLength(0);
    expect(r1.written).toBe(false);
    expect(r1.value).toEqual([{ id: 'r1' }]);
    expect(r2.written).toBe(false);
  });

  it('updater returns null on a missing file: the file is not created', async () => {
    const t = boot();
    const r = await t.App.FS.updateJson(P, () => null, []);
    expect(t.files.has(P)).toBe(false);
    expect(r.value).toEqual([]);
    expect(r.version).toBe(0);
  });

  it('updater throws: the error propagates unchanged, nothing is written', async () => {
    const t = boot({ [P]: JSON.stringify({ a: 1 }) });
    const boom = new Error('not an array');
    await expect(
      t.App.FS.updateJson(P, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(t.writes).toHaveLength(0);
  });

  it('someone wrote between the read and the write (ESTALE): reads again and reapplies — both changes stay', async () => {
    const t = boot({ [P]: JSON.stringify([{ id: 'r1' }]) });
    let once = true;
    t.hooks.beforeWrite = (path) => {
      if (!once || path !== P) return;
      once = false;
      // 別の書き手（AI・取り込み）が先に 1 件足した
      const f = t.files.get(P)!;
      t.files.set(P, { content: JSON.stringify([...JSON.parse(f.content), { id: 'other' }]), version: f.version + 1 });
    };
    let calls = 0;
    const r = await t.App.FS.updateJson(P, (list: any[]) => (calls++, [...list, { id: 'mine' }]), []);
    expect(calls).toBe(2);
    expect(t.json(P)).toEqual([{ id: 'r1' }, { id: 'other' }, { id: 'mine' }]);
    expect(r.version).toBe(3);
  });

  it('missing at the read, created by someone before the write: does not overwrite it — reapplies on top', async () => {
    const t = boot();
    let once = true;
    t.hooks.beforeWrite = (path) => {
      if (!once || path !== P) return;
      once = false;
      t.files.set(P, { content: JSON.stringify([{ id: 'other' }]), version: 1 });
    };
    await t.App.FS.updateJson(P, (list: any[]) => [...list, { id: 'mine' }], []);
    expect(t.json(P)).toEqual([{ id: 'other' }, { id: 'mine' }]);
  });

  it('keeps colliding: gives up with ESTALE after maxAttempts, leaving the other writer’s content', async () => {
    const t = boot({ [P]: JSON.stringify([]) });
    t.hooks.beforeWrite = (path) => {
      const f = t.files.get(path)!;
      t.files.set(path, { content: f.content, version: f.version + 1 });
    };
    let calls = 0;
    const err = await t.App.FS.updateJson(P, (list: any[]) => (calls++, [...list, 1]), [], { maxAttempts: 3 }).then(
      () => null,
      (e: any) => e,
    );
    expect(err && err.code).toBe('ESTALE');
    expect(calls).toBe(3);
    expect(t.writes).toHaveLength(0);
  });

  it('the default value is not shared between calls (an updater may mutate what it is given)', async () => {
    const t = boot();
    const dflt: any[] = [];
    const push = (list: any[]) => {
      list.push({ id: 'a' });
      return list;
    };
    await t.App.FS.updateJson('data/apps/x/a.json', push, dflt);
    await t.App.FS.updateJson('data/apps/x/b.json', push, dflt);
    expect(dflt).toEqual([]);
    expect(t.json('data/apps/x/b.json')).toEqual([{ id: 'a' }]);
  });

  it('writes the same format as writeJson (2-space JSON) and stays out of the chat log (silent)', async () => {
    const t = boot();
    await t.App.FS.updateJson(P, () => ({ a: [1] }), {});
    expect(t.files.get(P)!.content).toBe(JSON.stringify({ a: [1] }, null, 2));
    expect(t.writes[0].opts.silent).toBe(true);
  });
});

describe('App.FS.readJson (contract not changed by T-1435)', () => {
  it('still returns the default for a missing file, an unreadable stub and broken JSON', async () => {
    const t = boot({
      'a/stub.json': { content: '', version: 1, stub: true },
      'a/broken.json': '{"a":',
      'a/ok.json': '{"a":1}',
    });
    expect(await t.App.FS.readJson('a/none.json', 'D')).toBe('D');
    expect(await t.App.FS.readJson('a/stub.json', 'D')).toBe('D');
    expect(await t.App.FS.readJson('a/broken.json', 'D')).toBe('D');
    expect(await t.App.FS.readJson('a/ok.json', 'D')).toEqual({ a: 1 });
  });
});

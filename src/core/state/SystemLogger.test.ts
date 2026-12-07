import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SystemLogger, LOG_FILE_MAX_BYTES } from './SystemLogger';

/**
 * ログのファイルは大きさで区切る（T-1391）。
 * 追記はファイル全体の書き直しなので、1 本が大きくなるほど 1 回の追記が重くなる。
 * その日のファイルが上限以上になったら `<日付>.<n>.jsonl` に改名し、新しい `<日付>.jsonl` を始める。
 */

type FakeFile = { text: string; updatedAt: number };

/** 追記・大きさ・一覧・改名・削除だけを持つ偽の VFS（中身はメモリの上） */
function fakeVfs(initial: Record<string, { text: string; updatedAt?: number }> = {}) {
  const files = new Map<string, FakeFile>();
  for (const [p, f] of Object.entries(initial)) files.set(p, { text: f.text, updatedAt: f.updatedAt ?? Date.now() });
  const calls: string[] = [];
  const vfs = {
    exists: (_p: unknown, path: string) => files.has(path) || [...files.keys()].some((k) => k.startsWith(`${path}/`)),
    stat: (_p: unknown, path: string) => {
      const f = files.get(path);
      if (!f) throw new Error(`ENOENT ${path}`);
      return { size: new TextEncoder().encode(f.text).length };
    },
    listFiles: (_p: unknown, opts: { path: string; recursive?: boolean; detail?: boolean }) => {
      const under = [...files.keys()].filter((k) => k.startsWith(`${opts.path}/`)).sort();
      const hit = opts.recursive ? under : under.filter((k) => !k.slice(opts.path.length + 1).includes('/'));
      return opts.detail ? hit.map((k) => ({ kind: 'file', path: k, updatedAt: files.get(k)!.updatedAt })) : hit;
    },
    appendFile: async (_p: unknown, path: string, content: string) => {
      calls.push(`append ${path}`);
      const f = files.get(path);
      const text = f ? f.text + (f.text.endsWith('\n') ? '' : '\n') + content : content;
      files.set(path, { text, updatedAt: Date.now() });
      return 'ok';
    },
    rename: async (_p: unknown, from: string, to: string) => {
      calls.push(`rename ${from} -> ${to}`);
      if (files.has(to)) throw new Error(`EEXIST ${to}`);
      const f = files.get(from);
      if (!f) throw new Error(`ENOENT ${from}`);
      files.delete(from);
      files.set(to, f);
      return 'ok';
    },
    deleteFile: async (_p: unknown, path: string) => {
      calls.push(`delete ${path}`);
      files.delete(path);
      return 'ok';
    },
  };
  return { vfs: vfs as any, files, calls };
}

const DAY = '2026-12-07';
const DIR = 'system/logs/tool_events';
const BASE = `${DIR}/${DAY}.jsonl`;
const full = (ch = 'x') => ch.repeat(LOG_FILE_MAX_BYTES);

async function logAndFlush(logger: SystemLogger, category: string, payload: Record<string, unknown>) {
  await logger.log(category, payload);
  await (logger as any)._flush();
}

describe('SystemLogger: ログのファイルを大きさで区切る', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${DAY}T03:00:00Z`));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('上限は 1 MiB', () => {
    expect(LOG_FILE_MAX_BYTES).toBe(1024 * 1024);
  });

  it('上限より小さいうちは、その日のファイルに足すだけ（改名しない）', async () => {
    const f = fakeVfs({ [BASE]: { text: '{"a":1}' } });
    const logger = new SystemLogger(f.vfs);
    await logAndFlush(logger, 'tool_events', { n: 1 });
    await logAndFlush(logger, 'tool_events', { n: 2 });

    expect(f.calls).toEqual([`append ${BASE}`, `append ${BASE}`]);
    expect([...f.files.keys()]).toEqual([BASE]);
    expect(f.files.get(BASE)!.text.split('\n')).toHaveLength(3);
  });

  it('ファイルが無ければ作る（改名しない）', async () => {
    const f = fakeVfs();
    await logAndFlush(new SystemLogger(f.vfs), 'tool_events', { n: 1 });
    expect(f.calls).toEqual([`append ${BASE}`]);
  });

  it('上限に達していたら、足す前に <日付>.1.jsonl に改名し、新しい <日付>.jsonl に足す', async () => {
    const f = fakeVfs({ [BASE]: { text: full() } });
    await logAndFlush(new SystemLogger(f.vfs), 'tool_events', { n: 1 });

    expect(f.calls).toEqual([`rename ${BASE} -> ${DIR}/${DAY}.1.jsonl`, `append ${BASE}`]);
    // 古い中身は .1 に、新しい記録は素の名前に（素の名前がその日のいちばん新しい部分）
    expect(f.files.get(`${DIR}/${DAY}.1.jsonl`)!.text).toBe(full());
    const fresh = f.files.get(BASE)!.text;
    expect(fresh.split('\n')).toHaveLength(1);
    expect(JSON.parse(fresh).n).toBe(1);
  });

  it('境目: 上限より 1 バイト小さければ改名せず、ちょうどなら改名する', async () => {
    const under = fakeVfs({ [BASE]: { text: 'x'.repeat(LOG_FILE_MAX_BYTES - 1) } });
    await logAndFlush(new SystemLogger(under.vfs), 'tool_events', { n: 1 });
    expect(under.calls).toEqual([`append ${BASE}`]);

    const exact = fakeVfs({ [BASE]: { text: 'x'.repeat(LOG_FILE_MAX_BYTES) } });
    await logAndFlush(new SystemLogger(exact.vfs), 'tool_events', { n: 1 });
    expect(exact.calls[0]).toBe(`rename ${BASE} -> ${DIR}/${DAY}.1.jsonl`);
  });

  it('大きさは字の数でなくバイトで見る', async () => {
    // 「あ」は 3 バイト。字の数は上限の 1/3 強でも、バイトでは上限以上
    const f = fakeVfs({ [BASE]: { text: 'あ'.repeat(Math.ceil(LOG_FILE_MAX_BYTES / 3)) } });
    await logAndFlush(new SystemLogger(f.vfs), 'tool_events', { n: 1 });
    expect(f.calls[0]).toBe(`rename ${BASE} -> ${DIR}/${DAY}.1.jsonl`);
  });

  it('番号は置き場の名前から導く: 同じ日の .1・.2 が在れば .3（ほかの日・ほかの種類は数えない）', async () => {
    const f = fakeVfs({
      [`${DIR}/${DAY}.1.jsonl`]: { text: 'a' },
      [`${DIR}/${DAY}.2.jsonl`]: { text: 'b' },
      [`${DIR}/2026-12-06.7.jsonl`]: { text: 'old day' },
      [`system/logs/vfs_events/${DAY}.9.jsonl`]: { text: 'other category' },
      [BASE]: { text: full() },
    });
    // 覚えていないこと: 作りたての logger（再読み込みの後と同じ）でも続きの番号になる
    await logAndFlush(new SystemLogger(f.vfs), 'tool_events', { n: 1 });
    expect(f.calls[0]).toBe(`rename ${BASE} -> ${DIR}/${DAY}.3.jsonl`);
  });

  it('続けて上限に達すると .1・.2 と古い順に並ぶ', async () => {
    const f = fakeVfs({ [BASE]: { text: full('a') } });
    const logger = new SystemLogger(f.vfs);
    await logAndFlush(logger, 'tool_events', { n: 1 });
    f.files.set(BASE, { text: full('b'), updatedAt: Date.now() });
    await logAndFlush(logger, 'tool_events', { n: 2 });

    expect(f.files.get(`${DIR}/${DAY}.1.jsonl`)!.text[0]).toBe('a');
    expect(f.files.get(`${DIR}/${DAY}.2.jsonl`)!.text[0]).toBe('b');
    expect(JSON.parse(f.files.get(BASE)!.text).n).toBe(2);
  });

  it('種類ごとに別々に区切る（道具のログが上限でも、ほかの種類は改名しない）', async () => {
    const VFS_BASE = `system/logs/vfs_events/${DAY}.jsonl`;
    const f = fakeVfs({ [BASE]: { text: full() }, [VFS_BASE]: { text: '{"a":1}' } });
    const logger = new SystemLogger(f.vfs);
    await logger.log('tool_events', { n: 1 });
    await logger.log('vfs_events', { n: 1 });
    await (logger as any)._flush();

    expect(f.calls.filter((c) => c.startsWith('rename'))).toEqual([`rename ${BASE} -> ${DIR}/${DAY}.1.jsonl`]);
    expect(f.files.has(`system/logs/vfs_events/${DAY}.1.jsonl`)).toBe(false);
  });

  it('改名が投げても、追記はする（ログを落とさない）', async () => {
    const f = fakeVfs({ [BASE]: { text: full() } });
    f.vfs.rename = async () => {
      throw new Error('rename failed');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await logAndFlush(new SystemLogger(f.vfs), 'tool_events', { n: 1 });

    expect(f.calls).toEqual([`append ${BASE}`]);
    expect(f.files.get(BASE)!.text.endsWith('"n":1}')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('古いログの掃除は、区切った部分（<日付>.<n>.jsonl）も消す', async () => {
    const now = Date.now();
    const old = now - 8 * 24 * 60 * 60 * 1000;
    const f = fakeVfs({
      [`${DIR}/2026-11-29.jsonl`]: { text: 'a', updatedAt: old },
      [`${DIR}/2026-11-29.1.jsonl`]: { text: 'b', updatedAt: old },
      [`${DIR}/${DAY}.1.jsonl`]: { text: 'c', updatedAt: now },
      [BASE]: { text: 'd', updatedAt: now },
    });
    const purged = await new SystemLogger(f.vfs).purgeOldLogs(7);

    expect(purged).toBe(2);
    expect([...f.files.keys()].sort()).toEqual([`${DIR}/${DAY}.1.jsonl`, BASE].sort());
  });
});

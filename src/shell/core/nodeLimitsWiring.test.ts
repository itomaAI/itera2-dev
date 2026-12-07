import { describe, it, expect, beforeEach } from 'vitest';
import { wireNodeLimits } from './nodeLimitsWiring';
import { VfsService } from '../../core/vfs/VfsService';

/**
 * src/shell/core/nodeLimitsWiring.test.ts
 * 設定 preferences.vfsNodeLimits → VFS のノードの数の上限（T-0830）
 *
 * 押さえること: 起動のときの値が効く／設定が変わると次の操作から新しい線が効く／
 * 設定が壊れていても（preferences が無い・文字・vfsNodeLimits が配列・値が負）投げずに既定へ倒れる。
 * 書き込みで断られることは VFS の試験（core/vfs/NodeLimit.test.ts）が見る。ここは渡り方だけを、本物の VfsService で。
 */
function makeVfs() {
  // 数え・読みに要る口だけを持つ本物の VfsService（NodeStore は数だけ）
  const ns = { getNodeCount: () => 42, getTotalSize: () => 0 };
  return new VfsService(ns as any, {} as any, { normalizePath: (p: string) => p } as any, { publish() {} } as any);
}

class FakeConfig {
  prefs: unknown;
  listeners: Array<(config: unknown, changed: ReadonlySet<string>) => void> = [];
  constructor(prefs: unknown) {
    this.prefs = prefs;
  }
  get(_c: 'preferences') {
    return this.prefs;
  }
  onUpdate(cb: (config: unknown, changed: ReadonlySet<string>) => void) {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== cb);
    };
  }
  update(prefs: unknown) {
    this.prefs = prefs;
    for (const cb of this.listeners) cb({ preferences: prefs }, new Set(['preferences']));
  }
}

let vfs: VfsService;
beforeEach(() => {
  vfs = makeVfs();
});

describe('wireNodeLimits', () => {
  it('未設定なら既定（10 万・20 万）', () => {
    wireNodeLimits(vfs, new FakeConfig({ username: 'u' }));
    expect(vfs.getUsage().nodes).toEqual({ used: 42, warn: 100_000, max: 200_000 });
  });
  it('起動のときの設定の値が効く', () => {
    wireNodeLimits(vfs, new FakeConfig({ vfsNodeLimits: { warn: 10, max: 20 } }));
    expect(vfs.getNodeLimits()).toEqual({ warn: 10, max: 20 });
  });
  it('設定が変わると渡し直す（次の操作から新しい線）。購読をやめれば渡さない', () => {
    const cfg = new FakeConfig({});
    const off = wireNodeLimits(vfs, cfg);
    cfg.update({ vfsNodeLimits: { warn: 3, max: 5 } });
    expect(vfs.getNodeLimits()).toEqual({ warn: 3, max: 5 });
    cfg.update({}); // 既定に戻す
    expect(vfs.getNodeLimits()).toEqual({ warn: 100_000, max: 200_000 });
    off();
    cfg.update({ vfsNodeLimits: { warn: 1, max: 2 } });
    expect(vfs.getNodeLimits()).toEqual({ warn: 100_000, max: 200_000 });
  });
  it('壊れた設定でも投げずに既定へ倒れる（起動を止めない）', () => {
    const broken: unknown[] = [
      undefined,
      null,
      'prefs',
      42,
      { vfsNodeLimits: 'big' },
      { vfsNodeLimits: [1, 2] },
      { vfsNodeLimits: null },
      { vfsNodeLimits: { warn: -5, max: 'x' } },
      { vfsNodeLimits: { warn: 1e309, max: 0.5 } },
    ];
    for (const prefs of broken) {
      const v = makeVfs();
      expect(() => wireNodeLimits(v, new FakeConfig(prefs))).not.toThrow();
      expect(v.getNodeLimits()).toEqual({ warn: 100_000, max: 200_000 });
    }
    const cfg = new FakeConfig({});
    wireNodeLimits(vfs, cfg);
    expect(() => cfg.update('garbage')).not.toThrow();
    expect(() => {
      for (const cb of cfg.listeners) cb(null, new Set());
    }).not.toThrow();
    expect(vfs.getNodeLimits()).toEqual({ warn: 100_000, max: 200_000 });
  });
  it('warn > max は warn = max（倒すのは VFS）', () => {
    wireNodeLimits(vfs, new FakeConfig({ vfsNodeLimits: { warn: 300_000, max: 150_000 } }));
    expect(vfs.getNodeLimits()).toEqual({ warn: 150_000, max: 150_000 });
  });
});

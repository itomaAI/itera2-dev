// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Explorer } from './Explorer';
import { TreeView } from './TreeView';

/**
 * src/shell/panels/ExplorerStart.test.ts
 * 起動の間に木を 1 回だけ描く（T-1387）
 *
 * 以前は Explorer が構築のときに既定の並び・記号で木を描き、起動の配線が設定（sortWeight・rootIcons）を
 * 渡したところで、記号が変わった（AI の領域の ✨ が足される）ためにもう一度全部描いていた。
 * 実ブラウザで `#vfs-tree-root` が起動のたびに 2 回差し替わっていた（スタック: new Explorer → _bindVFS と、
 * SystemBootstrapper.boot → Explorer.setRootIcons）。
 * いまは構築では描かず、start() で 1 回描く。それまでに渡された並び・記号は控えるだけ。
 */

function setup() {
  document.body.innerHTML = '<div id="file-explorer"></div><div id="context-menu"></div>';
  let subscriber: ((m: any[]) => void) | null = null;
  const asked: string[] = [];
  const vfs: any = {
    getTreeLevel: (_p: any, dir: string) => {
      asked.push(dir);
      return dir === ''
        ? [
            { id: 'd', name: 'data', path: 'data', kind: 'directory', meta: { size: 0 } },
            { id: 'm', name: 'memory', path: 'memory', kind: 'directory', meta: { size: 0 } },
          ]
        : [];
    },
  };
  const eventBus: any = { subscribe: (fn: any) => (subscriber = fn) };
  const explorer = new Explorer(vfs, eventBus, {} as any, () => ({ type: 'user', id: 'local_user' }) as any);
  return { explorer, asked, emit: (m: any[]) => subscriber!(m) };
}

const tops = () => document.querySelectorAll('#vfs-tree-root').length;

describe('Explorer: 起動の間の描画は 1 回（T-1387）', () => {
  let render: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    render = vi.spyOn(TreeView.prototype, 'render');
  });
  afterEach(() => vi.restoreAllMocks());

  it('構築では描かず、並び・記号を渡しても描かない。start() で 1 回だけ描く（本命）', () => {
    const { explorer, asked } = setup();
    expect(render).not.toHaveBeenCalled();
    expect(tops()).toBe(0);

    explorer.setSortWeights({ data: 5 });
    explorer.setRootIcons({ memory: '✨' });
    expect(render).not.toHaveBeenCalled();
    expect(asked).toEqual([]);

    explorer.start();
    explorer.start();
    expect(render).toHaveBeenCalledTimes(1);
    expect(tops()).toBe(1);
    expect(asked).toEqual(['']);
    // 渡された記号で描いている（控えが効いている）
    const icon = document.querySelector('div[data-path="memory"] span') as HTMLElement;
    expect(icon.textContent).toBe('✨');
  });

  it('描き始めたあとは、並び・記号が変わったときだけ描き直す（今と同じ）', () => {
    const { explorer } = setup();
    explorer.setRootIcons({ memory: '✨' });
    explorer.start();
    render.mockClear();
    explorer.setRootIcons({ memory: '✨' });
    expect(render).not.toHaveBeenCalled();
    explorer.setRootIcons({ memory: '🧠' });
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('描き始める前の差分は当てない（start() がその時の VFS を描く）。後の差分は当てる', () => {
    const { explorer, emit } = setup();
    const mountChanged = [
      { type: 'MUTATE', nodeId: 'x', path: 'data', node: null, changedProperties: ['isMountPoint'] },
    ];
    emit(mountChanged);
    expect(render).not.toHaveBeenCalled();
    explorer.start();
    emit(mountChanged);
    expect(render).toHaveBeenCalledTimes(2);
  });
});

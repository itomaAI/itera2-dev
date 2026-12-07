/**
 * src/shell/panels/treeViewTestKit.ts
 * TreeView の試験の道具: 全ノードの木から「1 段を訊く関数」を作る（T-1387）
 *
 * TreeView は木を受け取らず、構築のときに受け取った関数へ 1 段ずつ訊く（VfsService.getTreeLevel の代わり）。
 * 試験は木を手で組むので、その木を答える関数をここで作る。
 *   - set(tree)     … 以後この木を答える（前の `render(tree)` に当たる）
 *   - provide(fn)   … 以後 fn の返す木を答える（前の `applyMutations(m, getTreeFn)` の 2 つ目に当たる）。
 *                     fn を呼ぶのは最上位を訊かれたとき（＝全部描き直すとき）に 1 回だけ。同じ描き直しの中で
 *                     下の段を訊かれたら、その木を使い回す。したがって fn の呼ばれた回数は全部描き直した回数
 *   - level(dir)    … TreeView に渡す関数。dir の直下を children を外して返す（無い・ファイルなら空）
 */
import type { TreeNode } from '../../core/vfs/types';

export function treeSource(initial: TreeNode[] = []) {
  let provider: () => TreeNode[] = () => initial;
  let cache: TreeNode[] | null = null;

  const childrenOf = (nodes: TreeNode[], dirPath: string): TreeNode[] => {
    if (dirPath === '') return nodes;
    for (const n of nodes) {
      if (n.path === dirPath) return n.kind === 'directory' ? n.children || [] : [];
      if (n.kind === 'directory' && n.children && dirPath.startsWith(n.path + '/')) {
        return childrenOf(n.children, dirPath);
      }
    }
    return [];
  };

  return {
    level: (dirPath: string): TreeNode[] => {
      if (dirPath === '' || cache === null) cache = provider();
      return childrenOf(cache, dirPath).map(({ children: _children, ...rest }) => ({ ...rest }));
    },
    set(tree: TreeNode[]) {
      provider = () => tree;
      cache = null;
    },
    provide(fn: () => TreeNode[]) {
      provider = fn;
      cache = null;
    },
  };
}

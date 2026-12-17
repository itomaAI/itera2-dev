/**
 * src/core/vfs/stubNode.ts
 * 「中身が手元に無い」を記録に写す（T-1432）。
 *
 * 手元は、プロバイダの向こう側の写しである。中身が手元に無いファイルは stub であり、stub は読むときに取り直す。
 * 「中身が手元に在るか」は、ノードの記録（contentRef）と実物（OPFS の鍵）の 2 か所に在る。食い違ったら、
 * 記録を実物に合わせる —— それがこの関数。読みの口（VfsService）・起動時の突き合わせ・fsck が同じものを使う。
 *
 * hash・大きさ・日付・版は据え置く。どれも「このファイルは何か」を言う値で、向こう側と突き合わせる材料になる。
 * 手元に無くなったのは中身だけである（プロバイダが作る stub ＝ CreateStubOp は、向こう側の値で meta を置き換える別の操作）。
 */

import type { VfsNode } from './types';

/** contentRef を外し、stub の印を付けた写しを返す（渡したノードは変えない） */
export function asStub(node: VfsNode): VfsNode {
  const stub: VfsNode = { ...node, meta: { ...node.meta, syncState: 'stub' } };
  delete stub.contentRef;
  return stub;
}

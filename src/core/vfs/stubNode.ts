/**
 * src/core/vfs/stubNode.ts
 * 「中身が手元に無い」を記録に写す（T-1432）。
 *
 * 手元は、プロバイダの向こう側の写しである。中身が手元に無いファイルは stub であり、stub は読むときに取り直す。
 * 「中身が手元に在るか」は、ノードの記録（contentRef）と実物（OPFS の鍵）の 2 か所に在る。食い違ったら、
 * 記録を実物に合わせる —— それがこの関数。読みの口（VfsService）・fsck が同じものを使う。
 *
 * hash・大きさ・日付・版は据え置く。どれも「このファイルは何か」を言う値で、向こう側と突き合わせる材料になる。
 * 手元に無くなったのは中身だけである（プロバイダが作る stub ＝ CreateStubOp は、向こう側の値で meta を置き換える別の操作）。
 */

import type { VfsNode } from './types';
import type { NodeStore } from './NodeStore';
import type { ContentStore } from './ContentStore';

/** contentRef を外し、stub の印を付けた写しを返す（渡したノードは変えない） */
export function asStub(node: VfsNode): VfsNode {
  const stub: VfsNode = { ...node, meta: { ...node.meta, syncState: 'stub' } };
  delete stub.contentRef;
  return stub;
}

/** 1 件ずつ実物を確かめるときに、並べて出す数 */
const CHECK_BATCH = 64;
/** 1 回の書き込みにまとめるノードの数 */
const COMMIT_BATCH = 500;

/**
 * 記録と実物の突き合わせ（T-1432）: 「中身は手元に在る」と言うのに鍵が無いノードを、まとめて stub にする。
 * fsck が使う（錠を取らずに、まとめて書く）。読みの口（VfsService）が 1 件ずつ行うのと同じ直し。
 * 起動のたびには行わない: 鍵の一覧を取る費用を、欠けの無い端末にも毎回払わせることになる。動いている間は、
 * 読みの口が 1 件見つけたときに、残りを 1 件ずつ錠の中で直す（VfsService の `_sweepMissingContents`）。
 *
 * 鍵の一覧を 1 回取り、一覧に無い鍵を指すノードだけを候補にする。候補は、その鍵を 1 つずつ見てから直す ——
 * stub にすると手元の中身への道が無くなるので、一覧に無いことだけでは決めない。
 * 一覧が取れなければ投げる（何も変えない）。
 *
 * @param knownKeys 既に取ってある鍵の一覧（fsck）。省けばここで取る
 * @returns checked: 見たノードの数（中身を指しているファイル）／stubs: stub にしたノード（書いた後の形）
 */
export async function reconcileMissingContents(
  nodeStore: Pick<NodeStore, 'getAllNodes' | 'commitTransaction'>,
  contentStore: Pick<ContentStore, 'getAllKeys' | 'exists'>,
  knownKeys?: ReadonlySet<string>,
): Promise<{ checked: number; stubs: VfsNode[] }> {
  const keys = knownKeys ?? new Set(await contentStore.getAllKeys());

  let checked = 0;
  const suspects: VfsNode[] = [];
  for (const node of nodeStore.getAllNodes()) {
    if (node.kind !== 'file' || !node.contentRef) continue;
    checked++;
    if (!keys.has(node.contentRef.key)) suspects.push(node);
  }

  const stubs: VfsNode[] = [];
  for (let i = 0; i < suspects.length; i += CHECK_BATCH) {
    const batch = suspects.slice(i, i + CHECK_BATCH);
    const present = await Promise.all(batch.map((node) => contentStore.exists(node.contentRef!)));
    batch.forEach((node, j) => {
      if (!present[j]) stubs.push(asStub(node));
    });
  }

  for (let i = 0; i < stubs.length; i += COMMIT_BATCH) {
    await nodeStore.commitTransaction(stubs.slice(i, i + COMMIT_BATCH), []);
  }
  return { checked, stubs };
}

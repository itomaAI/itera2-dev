/**
 * src/shell/core/nodeLimitsWiring.ts
 * 設定 `preferences.vfsNodeLimits` を VFS のノードの数の上限へ渡す配線（T-0830）。
 *
 * 配線は判定しない（P-0005）: 設定の値をそのまま `vfs.setNodeLimits(raw)` に渡すだけ。
 * 値が使えるか・どう倒すかは VFS の側（core/vfs/nodeLimits.ts）が 1 か所で決める。
 * 起動のとき 1 回と、設定が変わるたびに渡し直す（次の操作から新しい線が効く）。
 * 🔴 起動を止めない: 設定が壊れていても setNodeLimits は投げない（既定に倒れる）。
 */

export interface NodeLimitsTarget {
  setNodeLimits(raw: unknown): unknown;
}

export interface NodeLimitsConfigSource {
  get(category: 'preferences'): unknown;
  onUpdate(callback: (config: unknown, changed: ReadonlySet<string>) => void): () => void;
}

function rawOf(preferences: unknown): unknown {
  return preferences && typeof preferences === 'object'
    ? (preferences as { vfsNodeLimits?: unknown }).vfsNodeLimits
    : undefined;
}

/** 起動のときの値を渡し、設定の変化を購読する。購読をやめる関数を返す */
export function wireNodeLimits(vfs: NodeLimitsTarget, config: NodeLimitsConfigSource): () => void {
  vfs.setNodeLimits(rawOf(config.get('preferences')));
  return config.onUpdate((next) => {
    const prefs = next && typeof next === 'object' ? (next as { preferences?: unknown }).preferences : undefined;
    vfs.setNodeLimits(rawOf(prefs));
  });
}

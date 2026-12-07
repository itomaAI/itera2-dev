/**
 * src/core/vfs/nodeLimits.ts
 * VFS が持てるノード（ファイル＋フォルダ）の数の上限（T-0830）。
 *
 * VFS が上限を持つ量は 2 つ: バイト（VFS_HARD_LIMITS）と、ノードの数（ここ）。
 * 数の上限は 2 段 —— warn（知らせる線）と max（新しく作る操作を断る線）。
 * 数えるのは全ノード（stub・ゴミ箱・system/ の下も）。
 *
 * 値の持ち主は VFS。既定は定数（VFS_NODE_LIMITS）、`preferences.vfsNodeLimits` で上書きできる。
 * 配線（起動・設定の変化）は設定の値をそのまま `VfsService.setNodeLimits(raw)` に渡すだけで、
 * 値が使えるかの判定はここ 1 か所でする（配線は判定しない）。
 *
 * 🔴 起動を止めない: resolveNodeLimits は何を渡されても投げない。壊れた値はその欄だけ既定へ倒す。
 */
import { VFS_NODE_LIMITS } from '../../config/constants';

export interface NodeLimits {
  /** この数以上で知らせる */
  warn: number;
  /** 「いまの数＋作る数」がこれを超える操作を断る */
  max: number;
}

export const DEFAULT_NODE_LIMITS: Readonly<NodeLimits> = Object.freeze({
  warn: VFS_NODE_LIMITS.WARN,
  max: VFS_NODE_LIMITS.MAX,
});

/** 正の安全な整数か（文字・負・0・小数・NaN・Infinity・2^53 以上は外れる） */
function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * 設定の値（`preferences.vfsNodeLimits`。未設定なら undefined）を、使える上限へ倒す。
 * - オブジェクトでない（undefined・null・文字・配列 …）→ 既定
 * - 欄ごとに、正の整数でなければその欄だけ既定
 * - warn が max を超えるなら warn = max
 * 投げない（getter が投げるような値でも既定を返す）。
 */
export function resolveNodeLimits(raw: unknown): NodeLimits {
  let warnRaw: unknown;
  let maxRaw: unknown;
  try {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      warnRaw = (raw as { warn?: unknown }).warn;
      maxRaw = (raw as { max?: unknown }).max;
    }
  } catch {
    warnRaw = undefined;
    maxRaw = undefined;
  }
  const max = isPositiveInt(maxRaw) ? maxRaw : DEFAULT_NODE_LIMITS.max;
  let warn = isPositiveInt(warnRaw) ? warnRaw : DEFAULT_NODE_LIMITS.warn;
  if (warn > max) warn = max;
  return { warn, max };
}

/** 数を読みやすく（1,234,567）。言語に依らず同じ形 */
export function formatCount(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : String(n);
}

/** 断るときの文（容量の ENOSPC と同じ系統。数と上限を書く） */
export function nodeLimitMessage(used: number, adding: number, max: number): string {
  const head = `VFS node limit reached: ${formatCount(used)} of ${formatCount(max)} files and folders.`;
  const need = adding > 1 ? ` This operation would add ${formatCount(adding)}.` : '';
  return `${head}${need} Delete some, or raise preferences.vfsNodeLimits.max.`;
}

/**
 * src/config/constants.ts
 * Itera OS v2: System Constants
 */

// Providers configuration has been moved to VFS: system/registry/llm_profiles.json

export const VFS_HARD_LIMITS = {
  /** Maximum total size for VFS (4GB) */
  MAX_STORAGE_BYTES: 4 * 1024 * 1024 * 1024,

  /** Reserved space to guarantee system processes and logs can run (50MB) */
  SYSTEM_RESERVE_BYTES: 50 * 1024 * 1024,
};

/**
 * VFS が持てるノード（ファイル＋フォルダ。stub・ゴミ箱・system/ の下も数える）の数の既定（T-0830）。
 * WARN 以上で知らせ、「いまの数＋作る数」が MAX を超える新規作成を断る。
 * `preferences.vfsNodeLimits: { warn, max }` で上書きできる（倒し方は core/vfs/nodeLimits.ts）。
 */
export const VFS_NODE_LIMITS = {
  WARN: 100_000,
  MAX: 200_000,
};

/**
 * src/core/vfs/types.ts
 * Itera OS VFS v2: Core Types and Interfaces
 */

// ==========================================
// 1. Core Data Models (Metadata)
// ==========================================

export type PrincipalType = 'system' | 'user' | 'agent' | 'group' | 'app' | 'any';

export interface Principal {
  type: PrincipalType;
  id: string;
}

export type PermissionType = 'read' | 'write' | 'manage';

export interface AclRule {
  principal: Principal;
  permissions: PermissionType[];
}

export interface AccessControlList {
  owner: Principal;
  rules: AclRule[];
}

// OS全体で使い回す共通のPrincipal定数
export const SYSTEM_PRINCIPAL: Principal = { type: 'system', id: 'kernel' };
export const USER_PRINCIPAL: Principal = { type: 'user', id: 'local_user' };
export const AGENT_PRINCIPAL: Principal = { type: 'agent', id: 'Itera_AI' };

export interface VfsNode {
  id: string;
  name: string;
  parentId: string | null;
  kind: 'file' | 'directory';
  contentRef?: ContentRef;
  flags: VfsNodeFlags;
  meta: VfsNodeMeta;
  appHints?: AppHints;
  acl: AccessControlList;
}

export interface VfsNodeFlags {
  isSystem: boolean;
  isTrashed: boolean;
  isReadonly?: boolean;
  isHidden?: boolean;
}

export interface VfsNodeMeta {
  size: number;
  createdAt: number;
  updatedAt: number;
  /** ゴミ箱へ移した時刻（`trash/<この値>_<名前>` の頭と同じ）。ゴミ箱の外では undefined */
  deletedAt?: number;
  /**
   * ゴミ箱へ移す前の完全なパス（T-0470）。「元に戻す」（RestoreOp）がここへ戻す。
   * Windows の `$I`・freedesktop の `.trashinfo` の `Path=` に当たる。ゴミ箱の外では undefined。
   * 古いゴミ（この欄が付く前に消したもの）には無いので、戻すときは `opts.to` で先を指定する。
   */
  trashedFrom?: string;
  mimeType?: string;
  version: number;
  hash?: string;
  /**
   * 実体（バイト列）が手元にあるか無いか。**それだけを意味する。**
   *
   * ★ 名前が "sync" なので「同期の状態」に見えるが、そうではない。
   *   実質は `'stub'`（実体が無い）か、未設定（実体がある）かの 2 状態で、
   *   `'synced'` は実ファイルに付くことがない（`WriteFileOp` は実体化のとき delete する）。
   *   **`stub?: boolean` という名前にすべきだった。** 保存済みのノードに入っている値なので、
   *   改名には移行が要る。名前の綺麗さのために動いているものを止めない、という判断で据え置いている。
   *
   * ★ 「同期の管轄下か」とは**直交する**。そちらは保存しない ——
   *   `VfsStat.syncProvider` / `TreeNode.isVirtual` として、
   *   問い合わせのたびに ProviderManager のマウント表から導く（T-0352）。
   *   管轄を保存された印にすると、デーモンが落ちた・マウントを外したあとも嘘が残る。
   *
   * この値を読んでいる場所: 容量に数えない（NodeStore）／実体化の引き金（VfsService.readBlob）／
   * 移動・複製前の実体化（_hydrateIfNeeded）／中身検索を飛ばす（search_tools）／
   * 名前を薄く表示（TreeView）／バックアップから除外（backupExclusion）／同期デーモン。
   * **どれも「中身が手元にあるか」を訊いている。**
   */
  syncState?: 'synced' | 'stub';
}

export interface ContentRef {
  backend: 'opfs' | 'memory';
  key: string;
}

export interface AppHints {
  preferredAppId?: string;
}

// ==========================================
// 2. Mutation System (CDC for UI & Sync)
// ==========================================

export type VfsMutationType = 'ATTACH' | 'DETACH' | 'MUTATE';

export interface VfsMutation {
  type: VfsMutationType;
  nodeId: string;

  /**
   * ATTACH/MUTATE の場合は、変更後の最新ノードが含まれる
   * DETACH の場合は null となる
   */
  node: VfsNode | null;

  /**
   * ATTACH/MUTATE の場合は現在のパス
   * DETACH の場合は削除される直前のパス
   */
  path: string;

  /**
   * MUTATE の場合、変更されたプロパティのキーの一覧が格納される
   * 例: ['size', 'hash', 'updatedAt']
   */
  changedProperties?: string[];

  /**
   * Mutation の発生元となる Principal
   * これにより OS レベルでのエコーキャンセル（自身が起こした変更は自身に通知しない）を実現する
   */
  sourcePrincipal: Principal;

  /**
   * どの個体が起こしたか（エンジンの id・プロセスの pid。system・user は主体の id）。揮発で、ノードには保存しない。
   * エコーキャンセル（自分が起こした変更を自分に知らせない）は、主体ではなくこれを見る ——
   * 主体は「何として」（役割・アプリ）で、同じアプリの 2 つの個体は主体が同じになる（T-0903）
   */
  origin: string;
}

export interface SyncProviderConfig {
  onMutate: (mutations: VfsMutation[]) => Promise<void>;
  onFetchContent: (path: string) => Promise<boolean>;
  /**
   * 同じプロバイダの中の改名・移動を、向こう側（Storage / Drive / host）でも動かす（T-0689・任意）。
   * 核は手元を動かす**前**に呼び、true なら stub を実体化せずに動かす。false／例外なら
   * 「何も変えていない」として扱い、実体化してから動かす経路に戻る。
   * 持たないプロバイダ（既定）では、核が部分木の stub をすべて実体化してから動かす。
   * 持つかどうかはブリッジが関数の有無から導いてホストに提示する（別に宣言させない）。
   */
  onMove?: (oldPath: string, newPath: string) => Promise<boolean>;
}

// ==========================================
// 3. API Boundary Types (For UI, AI, and Guest Apps)
// ==========================================

export interface VfsStat {
  id: string;
  path: string;
  name: string;
  kind: 'file' | 'directory';
  size: number;
  createdAt: number;
  updatedAt: number;
  mimeType?: string;
  version: number;
  hash?: string;
  /** ゴミ箱の中だけ: 消した時刻と、元の場所（T-0470）。元の場所が無いものは古いゴミ */
  deletedAt?: number;
  trashedFrom?: string;
  /**
   * 実体が手元にあるか無いか（'stub' ＝ 無い）。**ファイル自身の性質**であり、node.meta に保存される。
   * 「同期の管轄下か」とは直交する（そちらは syncProvider を見る）。
   */
  syncState?: 'synced' | 'stub';
  flags: VfsNodeFlags;
  acl: AccessControlList;
  isMountPoint?: boolean;
  /**
   * この節点を担当する Sync Provider（マウント表に無ければ undefined）。**保存しない。**
   * 問い合わせのたびに ProviderManager のマウント表から導くので、
   * マウントを外せば次の問い合わせで消える（T-0352）。
   * 保存された印にすると、管轄が変わったあとも嘘が残る。
   *
   * ★ alive は「登録が在る」とは別（T-0353）。**マウントの登録はプロセスの死では消えない**ため、
   *   この値が在っても中身を取りに行けるとは限らない。取りに行けるかは alive を見る。
   */
  syncProvider?: { mountPath: string; pid: string; alive: boolean };
}

export interface TreeNode {
  id: string;
  name: string;
  path: string;
  kind: 'file' | 'directory';
  meta: VfsNodeMeta;
  children?: TreeNode[];
  /** このノード自身が Sync Provider のマウント地点である */
  isMountPoint?: boolean;
  /** Sync Provider の管轄下にある（マウント地点とその配下すべて） */
  isVirtual?: boolean;
}

export interface SyncStateItem {
  kind: 'file' | 'directory';
  /** バイト数。同期プロバイダはこれを索引へ書く。無いと相手側のスタブが 0 バイトになる（T-0351） */
  size?: number;
  createdAt?: number;
  updatedAt: number;
  version: number;
  hash?: string;
  syncState?: 'synced' | 'stub';
}

export type SyncStateTree = Record<string, SyncStateItem>;

export interface ListOptions {
  recursive?: boolean;
  detail?: boolean;
  ignoreHidden?: boolean;
  /**
   * ファイル名の模様（T-1389）。`*` だけが特別（0 字以上の任意の字）。大文字と小文字は区別しない。
   * 指定すると、名前がどれかに当たるファイルだけを返す（フォルダは返さない。recursive なら中は歩く）。例 `'*.md'`・`['*.md', '*.txt']`
   */
  name?: string | string[];
  /** 歩かない部分木（VFS のパス。そのパス自身と、その下の全部）。無いパスでもエラーにしない（T-1389） */
  exclude?: string | string[];
  /** 並び（T-1389）。既定 'path'（今までの並び）。'updatedAt' は更新の新しい順（同じ時刻はパスの順） */
  orderBy?: 'path' | 'updatedAt';
  /** 並べた後の先頭 n 件（正の整数。T-1389） */
  limit?: number;
}

/**
 * VfsService.listEntries の 1 件（T-1389）。ホストの中の呼び手（コマンドパレットなど）が、
 * 全部を列挙するときに flags・acl の写しを作らずに済ませるための軽い形。ゲストには出さない。
 */
export interface VfsListEntry {
  id: string;
  path: string;
  name: string;
  kind: 'file' | 'directory';
  size: number;
  updatedAt: number;
  syncState?: 'synced' | 'stub';
}

export interface ReadOptions {
  bypassFetch?: boolean;
  encoding?: 'binary' | 'base64' | 'dataurl' | 'utf8';
  /**
   * `readBlob` で返す Blob（OPFS の File handle）を持ち続ける者（プロセスの pid）。T-0791。
   * 付けると、そのファイルが書き直されても古い実体は `releaseContent(holder)` まで消されない。
   * 読んですぐ展開する（`text()`／`arrayBuffer()`）だけなら付けない。
   */
  holder?: string;
}

export interface WriteOptions {
  overwrite?: boolean;
  system?: boolean;
  /**
   * 日付を明示して書く（T-0351）。スタブの中身を取り寄せる「実体化」で使う。
   * 指定が無ければ従来どおり、書いた時刻が updatedAt になる。
   */
  meta?: { createdAt?: number; updatedAt?: number };
  /**
   * 版の照合（T-0715）。読んだときの版を添えると、書く瞬間にノードの版と比べ、違えば
   * 1 文字も書かずに VfsError('ESTALE') で断る（その間に誰かが書いた）。
   * 0 は「まだ無いはず」（既にあれば ESTALE）。省略すれば今までどおり比べない。
   */
  ifVersion?: number;
}

/** readFileWithVersion の戻り（T-0715）。version は中身を読みに行く前のノードの版 */
export interface TextWithVersion {
  content: string;
  version: number;
}

/** updateFile の戻り（T-0715）。attempts は ESTALE で読み直した回数を含む試行の数 */
export interface UpdateResult {
  message: string;
  version: number;
  attempts: number;
}

export interface DeleteOptions {
  permanent?: boolean;
}

/** ゴミ箱から戻す（T-0470）。`to` を省くと node.meta.trashedFrom へ。同名があれば `名前 (2).拡張子` のように避ける */
export interface RestoreOptions {
  to?: string;
}

export interface MkdirOptions {}

export interface RenameOptions {}

export interface CopyOptions {}

export interface StubOptions {}

/**
 * src/core/vfs/VfsService.ts
 * Itera OS VFS v2: Main File System API (Facade)
 */

import {
  SYSTEM_PRINCIPAL,
  type VfsNode,
  type VfsNodeMeta,
  type VfsStat,
  type VfsListEntry,
  type ListOptions,
  type ReadOptions,
  type WriteOptions,
  type DeleteOptions,
  type RestoreOptions,
  type MkdirOptions,
  type RenameOptions,
  type CopyOptions,
  type StubOptions,
  type TextWithVersion,
  type UpdateResult,
  type SyncStateTree,
  type TreeNode,
  type Principal,
  type AccessControlList,
  type ContentRef,
} from './types';
import type { NodeStore } from './NodeStore';
import { isContentMissing, type ContentStore } from './ContentStore';
import type { PathResolver } from './PathResolver';
import type { VfsEventBus } from './VfsEventBus';
import { VfsLockManager } from './VfsLockManager';
import { VfsAuth } from './VfsAuth';
import type { VfsContext } from './operations/BaseOperation';
import { WriteFileOp, AppendFileOp, MkdirOp, CreateStubOp } from './operations/WriteOps';
import { DeleteFileOp, RenameOp, CopyOp, RestoreOp } from './operations/TransferOps';
import { SetAclOp, SetAclRecursiveOp } from './operations/AclOps';
import type { ProviderManager } from './ProviderManager';
import { VfsTransaction } from './VfsTransaction';
import { asStub } from './stubNode';
import { VFS_HARD_LIMITS } from '../../config/constants';
import { VfsError, isVfsError } from './VfsError';
import { copyJson } from './copyJson';
import { parseListFilter, isExcluded, TopN, type ListFilter } from './listFilter';
import { VfsHandle, actorOf, type Actor, type Who } from './VfsHandle';
import { resolveNodeLimits, type NodeLimits } from './nodeLimits';

export class VfsService {
  private nodeStore: NodeStore;
  private contentStore: ContentStore;
  private pathResolver: PathResolver;
  private lockManager: VfsLockManager;
  private auth: VfsAuth;
  private context: VfsContext;
  private providerManager?: ProviderManager;

  constructor(nodeStore: NodeStore, contentStore: ContentStore, pathResolver: PathResolver, eventBus: VfsEventBus) {
    this.nodeStore = nodeStore;
    this.contentStore = contentStore;
    this.pathResolver = pathResolver;
    this.lockManager = new VfsLockManager();
    this.auth = new VfsAuth(nodeStore);
    this.context = {
      nodeStore,
      contentStore,
      pathResolver,
      eventBus,
      lockManager: this.lockManager,
      auth: this.auth,
      vfs: this,
      nodeLimits: resolveNodeLimits(undefined),
    };
  }

  /**
   * ノードの数の上限を設定の値から決める（T-0830）。`raw` は `preferences.vfsNodeLimits` をそのまま
   * （未設定なら undefined）。使えない値は、その欄だけ既定へ倒す（core/vfs/nodeLimits.ts）。投げない。
   * 次の操作から新しい線が効く。決まった値を返す。
   */
  setNodeLimits(raw: unknown): NodeLimits {
    const limits = resolveNodeLimits(raw);
    this.context.nodeLimits = limits;
    return { ...limits };
  }

  /** いま効いているノードの数の上限 */
  getNodeLimits(): NodeLimits {
    return { ...(this.context.nodeLimits ?? resolveNodeLimits(undefined)) };
  }

  public setProviderManager(pm: ProviderManager): void {
    this.providerManager = pm;
    this.context.providerManager = pm;
  }

  public getProviderManager(): ProviderManager | undefined {
    return this.providerManager;
  }

  /**
   * パスを変える操作（改名・移動・ゴミ箱・復元・複製）の前に、部分木の stub をすべて実体化する（T-0689）。
   *
   * ★ 移動元と移動先のプロバイダが同じでも実体化する。
   *   以前は「同じプロバイダなら向こうで追従できる」として飛ばしていたが、追従できるプロバイダは 1 本も無い
   *   （firebase_sync / gdrive_sync / local_bridge はいずれもパスを鍵にした 3-way 照合で、
   *   ディレクトリの改名は親 1 件の DETACH / ATTACH しか出ない）。stub の中身を取りに行く鍵はパスだけなので、
   *   パスを変えた瞬間に新パスでは取れず、旧パスは次の照合で「ローカルで消された」と読まれて向こう側からも消える
   *   —— 唯一の実体が失われる（ミャク楽で実際に起きた）。
   * ★ 1 本でも取れなければ VfsError('ESTUB') を投げ、操作そのものを止める（何も動かさない）。
   *   取れない stub を運ぶと、その時点で中身を取り戻す手段が無くなる。以前は warn して続行していた。
   * ★ 量では断らない（2026-10-21 山内さん）。「向こう側で動かす」は利用者にはできないので、断ると詰む。
   *   遅くても落とし切る。
   * ★ 鍵の無いファイル（記録は「中身は手元に在る」と言うが、実物が無い）も stub と同じに扱う（T-1432）。
   *   記録だけを信じて動かすと、新しいパスでは取り直せず、旧パスは向こう側からも消える（上と同じ失い方）。
   *   だから動かす前に、部分木のファイルの鍵を 1 つずつ見る。費用は動かすファイルの数だけで、ここでしか払わない
   *   （起動のたびに全部を突き合わせることはしない）。
   * ★ 例外は、プロバイダ自身が「向こう側でも動かせる」と申し出ている改名・移動（`opts.delegateMove`。
   *   RenameOp だけが付ける）。同じプロバイダの中で、行き先がゴミ箱でなく、動かすのがそのプロバイダ自身でなければ、
   *   先に onMove を頼み、true なら実体化せずに動かす（向こうを先に動かし、成功してから手元を動かす。
   *   逆だと手元の巻き戻しが要る）。false／例外は「何も変えていない」と読み、実体化の経路に戻る。
   *   複製・ゴミ箱・復元・プロバイダ跨ぎは常に実体化（複製には向こうに口が無く、trash/ は同期の外）。
   */
  public async _hydrateIfNeeded(
    principal: Principal,
    srcPath: string,
    destPath: string,
    opts: { delegateMove?: boolean; origin?: string } = {},
  ): Promise<void> {
    const id = this.pathResolver.getIdByPath(srcPath);
    if (!id) return;

    if (opts.delegateMove && (await this._delegateMove(opts.origin ?? principal.id, srcPath, destPath))) return;

    const stubs: string[] = [];
    // 記録の上では中身が手元に在るファイル。実物を確かめる
    const held: Array<{ path: string; ref: ContentRef }> = [];
    const collect = (nodeId: string, currentPath: string) => {
      const node = this.nodeStore.getNode(nodeId);
      if (!node) return;
      if (node.kind === 'file') {
        if (node.meta.syncState === 'stub') stubs.push(currentPath);
        else if (node.contentRef) held.push({ path: currentPath, ref: node.contentRef });
      } else if (node.kind === 'directory') {
        for (const child of this.nodeStore.getChildren(nodeId)) collect(child.id, `${currentPath}/${child.name}`);
      }
    };
    collect(id, srcPath);
    // 鍵の無いファイルも、中身が手元に無いものとして同じ列に入れる（読みの口が stub に直して取り寄せる。T-1432）
    for (let i = 0; i < held.length; i += VfsService.CONTENT_CHECK_BATCH) {
      const batch = held.slice(i, i + VfsService.CONTENT_CHECK_BATCH);
      const present = await Promise.all(batch.map((h) => this.contentStore.exists(h.ref)));
      batch.forEach((h, j) => {
        if (!present[j]) stubs.push(h.path);
      });
    }
    if (stubs.length === 0) return;

    if (!this.providerManager) {
      throw new VfsError(
        'ESTUB',
        `Cannot move or copy ${srcPath} to ${destPath}: ${stubs[0]} has no contents on this device and no provider can fetch it. Nothing was changed.`,
      );
    }

    for (const path of stubs) {
      try {
        await this.readBlob(principal, path);
      } catch (e: any) {
        throw new VfsError(
          'ESTUB',
          `Cannot move or copy ${srcPath} to ${destPath}: the contents of ${path} are not on this device and could not be fetched` +
            ` (${stubs.length} stub file(s) under ${srcPath}). Nothing was changed. Fetch it first (is its sync provider running?)` +
            ` or delete it permanently ({ permanent: true }). Reason: ${e?.message || e}`,
        );
      }
    }
  }

  /** 改名・移動を担当プロバイダに任せられるか試す（T-0689）。条件が揃わなければ頼まずに false */
  private async _delegateMove(origin: string, srcPath: string, destPath: string): Promise<boolean> {
    if (!this.providerManager) return false;
    if (destPath === 'trash' || destPath.startsWith('trash/')) return false;
    if (this.pathResolver.getIdByPath(destPath) !== undefined) return false; // 行き先が在れば改名は失敗する。向こうを先に動かさない

    const srcInfo = this.providerManager.findProviderForPath(srcPath);
    const destInfo = this.providerManager.findProviderForPath(destPath);
    if (!srcInfo || !destInfo || srcInfo.pid !== destInfo.pid) return false;
    if (!srcInfo.capabilities.move) return false;
    // プロバイダ自身の改名（衝突の写し `(Conflicted Copy)` など）は手元だけの操作。向こうへ跳ね返さない（エコー）
    // 見るのは個体の印（origin）。主体はアプリから決まるので、同じアプリの別の個体と見分けられない（T-0903）
    if (origin === srcInfo.pid) return false;

    return await this.providerManager.moveContent(srcPath, destPath);
  }

  /** この者として触る取っ手を作る（T-0903。説明は VfsHandle.ts） */
  as(actor: Actor): VfsHandle {
    return new VfsHandle(this, actor);
  }

  exists(principal: Principal, path: string): boolean {
    const normPath = this.pathResolver.normalizePath(path);
    const id = this.pathResolver.getIdByPath(normPath);
    if (id === undefined) return false;

    if (id !== null) {
      const node = this.nodeStore.getNode(id);
      if (node && !this.auth.hasPermission(principal, node, 'read')) {
        return false;
      }
    }
    return true;
  }

  stat(principal: Principal, path: string): VfsStat {
    const id = this.pathResolver.getIdByPath(path);
    if (id === undefined) throw new VfsError('ENOENT', `File or directory not found: ${path}`);

    this.auth.checkNodePermission(principal, id, 'read');

    if (id === null) {
      return {
        id: '',
        path: '',
        name: 'root',
        kind: 'directory',
        size: 0,
        createdAt: 0,
        updatedAt: 0,
        version: 1,
        flags: { isSystem: true, isTrashed: false },
        acl: this.auth.getDefaultAcl(SYSTEM_PRINCIPAL, null),
      };
    }

    const node = this.nodeStore.getNode(id)!;
    const nodePath = this.pathResolver.getPathById(node.id);
    const stat: VfsStat = {
      id: node.id,
      path: nodePath,
      name: node.name,
      kind: node.kind,
      size: node.meta.size,
      createdAt: node.meta.createdAt,
      updatedAt: node.meta.updatedAt,
      mimeType: node.meta.mimeType,
      version: node.meta.version,
      hash: node.meta.hash,
      syncState: node.meta.syncState,
      flags: JSON.parse(JSON.stringify(node.flags)),
      acl: JSON.parse(JSON.stringify(node.acl)),
    };
    // ゴミ箱の中身だけが持つ 2 つ（T-0470）。無いものを undefined で並べない
    if (node.meta.deletedAt !== undefined) stat.deletedAt = node.meta.deletedAt;
    if (node.meta.trashedFrom !== undefined) stat.trashedFrom = node.meta.trashedFrom;

    // 「同期の管轄下か」は保存せず、ここで毎回導く（T-0352）。
    // syncState（実体の有無）とは直交する量である。
    //
    // ★ getTree の isVirtual と違い、ルートマウント（mountPath === ''）も隠さない。
    //   木では「全ディレクトリが該当して印の情報量がゼロになる」ため境界から先だけに印を付けるが、
    //   stat は 1 件を名指しで問う場面なので、担当が居るかどうかを省くと
    //   「取りに行ける stub」と「取りに行けない stub（孤児）」を区別できなくなる。
    if (this.providerManager) {
      if (this.providerManager.isMountPoint(nodePath)) stat.isMountPoint = true;
      const info = this.providerManager.findProviderForPath(nodePath);
      if (info) {
        stat.syncProvider = {
          mountPath: info.mountPath,
          pid: info.pid,
          // 「登録が在る」と「いま取りに行ける」は別（T-0353）。
          // マウントはプロセスの死では消えないので、ここも毎回導く。
          alive: this.providerManager.isProviderAlive(info.pid),
        };
      }
    }

    return stat;
  }

  listFiles(principal: Principal, options: ListOptions & { path?: string } = {}): (string | VfsStat)[] {
    const filter = parseListFilter(options, (p) => this.pathResolver.normalizePath(p));
    const root = this._listRoot(principal, options.path);
    if (root.file) {
      if (filter && !this._listFileRootPasses(root.file, root.path, filter)) return [];
      return options.detail ? [this.stat(principal, root.path)] : [root.path];
    }
    if (options.detail) {
      return this._listWalk(
        principal,
        root,
        options,
        filter,
        (node, p) => this._listEntry(node, p),
        (s) => s.path,
      );
    }
    return this._listWalk(
      principal,
      root,
      options,
      filter,
      (_node, p) => p,
      (p) => p,
    );
  }

  /**
   * ホストの中の呼び手のための軽い列挙（T-1389）。ゲストには出さない（`fs:list` は listFiles）。
   * 歩き方・隠し・権限・絞り込み・並び・ファイルを指したとき・無いパスは listFiles と同じで、1 件が VfsStat でなく
   * 7 欄の VfsListEntry になる（flags・acl の写しを作らない）。`detail` は見ない。
   */
  listEntries(principal: Principal, options: Omit<ListOptions, 'detail'> & { path?: string } = {}): VfsListEntry[] {
    const make = (node: VfsNode, path: string): VfsListEntry => ({
      id: node.id,
      path,
      name: node.name,
      kind: node.kind,
      size: node.meta.size,
      updatedAt: node.meta.updatedAt,
      syncState: node.meta.syncState,
    });
    const filter = parseListFilter(options, (p) => this.pathResolver.normalizePath(p));
    const root = this._listRoot(principal, options.path);
    if (root.file) {
      if (filter && !this._listFileRootPasses(root.file, root.path, filter)) return [];
      return [make(root.file, root.path)];
    }
    return this._listWalk(principal, root, options, filter, make, (e) => e.path);
  }

  /** 列挙の根: 無ければ ENOENT、読めなければ EACCES。ファイルなら file にそのノード */
  private _listRoot(principal: Principal, path?: string): { path: string; id: string | null; file?: VfsNode } {
    const rootPath = this.pathResolver.normalizePath(path || '');
    const rootId = this.pathResolver.getIdByPath(rootPath);

    if (rootId === undefined) throw new VfsError('ENOENT', `Path not found: ${rootPath}`);
    this.auth.checkNodePermission(principal, rootId, 'read');

    if (rootId !== null) {
      const rootNode = this.nodeStore.getNode(rootId)!;
      if (rootNode.kind === 'file') return { path: rootPath, id: rootId, file: rootNode };
    }
    return { path: rootPath, id: rootId };
  }

  /** ファイルを指したときも絞り込みは掛かる: 名前が当たらない・除く部分木の中なら返さない（limit は 1 以上なので切らない） */
  private _listFileRootPasses(file: VfsNode, path: string, filter: ListFilter): boolean {
    if (filter.exclude && isExcluded(path, filter.exclude)) return false;
    if (filter.names && !filter.names.some((m) => m.test(file.name))) return false;
    return true;
  }

  /**
   * 根の下を歩いて 1 件ずつ make で作り、並べる。
   *
   * 歩きながらパスを作る（親のパス＋名前）。1 件ごとに根まで遡る getPathById は呼ばない（T-1389）。
   * 根のパスは normalizePath した名前の並びで、getIdByPath がその名前で辿ったものなので getPathById(rootId) と同じ。
   *
   * 絞り込み（filter）が在るとき（T-1389 の B）:
   *   name    … 当たらないファイルは作らない（権限も見ない）。フォルダは返さないが、recursive なら中は歩く
   *   exclude … その部分木には降りない。根が除く部分木の中なら何も返さない
   *   orderBy … 'updatedAt' は新しい順、同じ時刻はパスの順
   *   limit   … 並べた後の先頭 n 件。n が小さければ n 件だけを持つ（TopN）。返す物だけを make で作る
   */
  private _listWalk<T>(
    principal: Principal,
    root: { path: string; id: string | null },
    options: ListOptions,
    filter: ListFilter | null,
    make: (node: VfsNode, path: string) => T,
    pathOf: (item: T) => string,
  ): T[] {
    const { recursive, ignoreHidden } = options;
    // 並びは今までと同じ String#localeCompare（既定のロケール）。localeCompare は呼ぶたびに比べる規則を作り直すので、
    // 同じ規則（引数なしの Intl.Collator）を 1 つ作って使い回す。Array#sort は安定で、入れる順（歩く順）も前と同じ。
    const compare = new Intl.Collator().compare;

    if (!filter) {
      const items: T[] = [];
      const walk = (parentId: string | null, parentPath: string) => {
        for (const node of this.nodeStore.getChildren(parentId)) {
          // isHidden は常に飛ばす。ignoreHidden は名前が '.' で始まる物も飛ばす（どちらも下は歩かない）
          if (node.flags.isHidden) continue;
          if (ignoreHidden && node.name.startsWith('.')) continue;
          if (!this.auth.hasPermission(principal, node, 'read')) continue;

          const p = parentPath ? `${parentPath}/${node.name}` : node.name;
          items.push(make(node, p));
          if (node.kind === 'directory' && recursive) walk(node.id, p);
        }
      };
      walk(root.id, root.path);
      return items.sort((a, b) => compare(pathOf(a), pathOf(b)));
    }

    const { names, exclude } = filter;
    if (exclude && isExcluded(root.path, exclude)) return [];

    type Hit = { node: VfsNode; path: string };
    const byPath = (a: Hit, b: Hit) => compare(a.path, b.path);
    const cmp =
      filter.orderBy === 'updatedAt'
        ? (a: Hit, b: Hit) => b.node.meta.updatedAt - a.node.meta.updatedAt || byPath(a, b)
        : byPath;
    const top = new TopN<Hit>(cmp, filter.limit);

    const walk = (parentId: string | null, parentPath: string) => {
      for (const node of this.nodeStore.getChildren(parentId)) {
        if (node.flags.isHidden) continue;
        if (ignoreHidden && node.name.startsWith('.')) continue;
        const isFile = node.kind === 'file';
        if (names && isFile && !names.some((re) => re.test(node.name))) continue;
        if (!this.auth.hasPermission(principal, node, 'read')) continue;

        const p = parentPath ? `${parentPath}/${node.name}` : node.name;
        // 根とその上は除かれていない（上で見た）ので、ここで見るのは p 自身だけでよい（除いた所には降りない）
        if (exclude && exclude.has(p)) continue;
        if (!names || isFile) top.push({ node, path: p });
        if (!isFile && recursive) walk(node.id, p);
      }
    };
    walk(root.id, root.path);
    return top.result().map((h) => make(h.node, h.path));
  }

  /**
   * listFiles の detail の 1 件（13 欄。stat() と違い、ゴミ箱の欄・管轄の印は付けない）。
   * flags・acl は繋がっていない写し（返した物を書き換えても索引は変わらない）。写し方は JSON の往復と同じ結果（copyJson）。
   */
  private _listEntry(node: VfsNode, path: string): VfsStat {
    return {
      id: node.id,
      path,
      name: node.name,
      kind: node.kind,
      size: node.meta.size,
      createdAt: node.meta.createdAt,
      updatedAt: node.meta.updatedAt,
      mimeType: node.meta.mimeType,
      version: node.meta.version,
      hash: node.meta.hash,
      syncState: node.meta.syncState,
      flags: copyJson(node.flags),
      acl: copyJson(node.acl),
    };
  }
  private _filterTreeByPermission(principal: Principal, nodes: TreeNode[]): TreeNode[] {
    if (principal.type === 'system') return nodes;
    return nodes.filter((node) => {
      const vfsNode = this.nodeStore.getNode(node.id);
      if (!vfsNode || !this.auth.hasPermission(principal, vfsNode, 'read')) return false;
      if (node.children) node.children = this._filterTreeByPermission(principal, node.children);
      return true;
    });
  }

  getTree(principal: Principal): TreeNode[] {
    const fullTree = this.pathResolver.buildTree();
    const filtered = this._filterTreeByPermission(principal, fullTree);

    if (this.providerManager) {
      // マウントポイント自身の印（isMountPoint）に加えて、
      // 「ルート以外の同期プロバイダの管轄下にあるか」（isVirtual）を配る。
      //
      // ★ ルートマウント（mountPath === ''）は印を付けない。
      //   Google ドライブ同期は VFS 全体をマウントしうる。その構成では
      //   「プロバイダの管轄下か」で印を付けると**全ディレクトリが該当**し、
      //   印としての情報量がゼロになる（実際にそうなった）。
      //   印が意味を持つのは、管轄が**切り替わる境界**から先だけである。
      //
      // マウントは最長前置一致なので、親が非ルートのマウント配下なら
      // 子も必ず同じマウントの配下になる。その性質を使って親から伝播させる。
      const attachMountInfo = (nodes: TreeNode[], parentIsVirtual: boolean) => {
        for (const node of nodes) {
          if (this.providerManager!.isMountPoint(node.path)) {
            node.isMountPoint = true;
          }
          const info = parentIsVirtual ? null : this.providerManager!.findProviderForPath(node.path);
          const isVirtual = parentIsVirtual || (!!info && info.mountPath !== '');
          if (isVirtual) node.isVirtual = true;
          if (node.children) attachMountInfo(node.children, isVirtual);
        }
      };
      attachMountInfo(filtered, false);
    }

    return filtered;
  }

  /**
   * 1 つのフォルダの直下だけを返す（`children` は付けない）。`path === ''` は最上位（T-1387）。
   *
   * エクスプローラの木は、祖先が全部開いているノードだけを行にする。1 段の中身は、見せるその時にここへ訊く。
   * 以前は getTree で全ノードの木を組んで渡していたので、閉じたフォルダの中身まで組み・描いていた
   * （3.5 万ノードで起動が 1.4〜2.4 秒止まり、DOM が 18 万要素）。
   *
   * 答えは getTree の同じ場所と同じにする:
   *   - 読めないノードは返さない（_filterTreeByPermission と同じ判定）。getTree は読めないノードの部分木ごと
   *     落とすので、訊かれたフォルダ自身か祖先が読めなければ空を返す
   *   - isMountPoint / isVirtual は getTree と同じ意味。getTree は親から伝えているが、マウントは最長前置一致なので
   *     子のパスで findProviderForPath を引いても同じ答えになる（ルート以外のマウントの配下なら、より深い一致も
   *     ルート以外である）
   *   - 隠しノードは getTree（buildTree）と同じく落とさない。並びも buildTree と同じ（表示の並びは TreeView が決める）
   * 無いパス・ファイルを指したときは空を返す（木を描く途中で投げない。行が古いだけのことがある）。
   */
  getTreeLevel(principal: Principal, path: string = ''): TreeNode[] {
    const dirPath = this.pathResolver.normalizePath(path);
    const dirId = this.pathResolver.getIdByPath(dirPath);
    if (dirId === undefined) return [];

    if (dirId !== null) {
      const dirNode = this.nodeStore.getNode(dirId);
      if (!dirNode || dirNode.kind !== 'directory') return [];
      if (principal.type !== 'system') {
        let cur: VfsNode | undefined = dirNode;
        while (cur) {
          if (!this.auth.hasPermission(principal, cur, 'read')) return [];
          cur = cur.parentId === null ? undefined : this.nodeStore.getNode(cur.parentId);
        }
      }
    }

    const level: TreeNode[] = this.nodeStore.getChildren(dirId).map((node) => ({
      id: node.id,
      name: node.name,
      path: dirPath ? `${dirPath}/${node.name}` : node.name,
      kind: node.kind,
      meta: node.meta,
    }));
    level.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const filtered = this._filterTreeByPermission(principal, level);

    if (this.providerManager) {
      for (const node of filtered) {
        if (this.providerManager.isMountPoint(node.path)) node.isMountPoint = true;
        const info = this.providerManager.findProviderForPath(node.path);
        if (info && info.mountPath !== '') node.isVirtual = true;
      }
    }
    return filtered;
  }

  getSyncState(principal: Principal, path: string = ''): SyncStateTree {
    const rootPath = this.pathResolver.normalizePath(path);
    const rootId = this.pathResolver.getIdByPath(rootPath);

    if (rootId === undefined) throw new VfsError('ENOENT', `Path not found: ${rootPath}`);
    this.auth.checkNodePermission(principal, rootId, 'read');

    const result: SyncStateTree = {};
    const traverse = (parentId: string | null) => {
      const children = this.nodeStore.getChildren(parentId);
      for (const node of children) {
        if (node.flags.isHidden) continue;
        if (!this.auth.hasPermission(principal, node, 'read')) continue;
        const nodePath = this.pathResolver.getPathById(node.id);
        result[nodePath] = {
          kind: node.kind,
          size: node.meta.size,
          createdAt: node.meta.createdAt,
          updatedAt: node.meta.updatedAt,
          version: node.meta.version,
          hash: node.meta.hash,
          syncState: node.meta.syncState,
        };
        if (node.kind === 'directory') traverse(node.id);
      }
    };

    if (rootId !== null) {
      const rootNode = this.nodeStore.getNode(rootId)!;
      result[rootPath] = {
        kind: rootNode.kind,
        size: rootNode.meta.size,
        createdAt: rootNode.meta.createdAt,
        updatedAt: rootNode.meta.updatedAt,
        version: rootNode.meta.version,
        hash: rootNode.meta.hash,
        syncState: rootNode.meta.syncState,
      };
      if (rootNode.kind === 'directory') traverse(rootId);
    } else {
      result[''] = { kind: 'directory', updatedAt: 0, version: 1, syncState: 'synced' };
      traverse(null);
    }
    return result;
  }

  getAcl(principal: Principal, path: string): AccessControlList {
    const normPath = this.pathResolver.normalizePath(path);
    const id = this.pathResolver.getIdByPath(normPath);
    if (!id) throw new VfsError('ENOENT', `Not found: ${normPath}`);

    this.auth.checkNodePermission(principal, id, 'read');
    const node = this.nodeStore.getNode(id)!;
    return JSON.parse(JSON.stringify(node.acl));
  }

  /**
   * この端末の VFS の容量。`used` は索引（NodeStore）の総量で system の分を含む。
   * `reserved` は system 予約（利用者・ゲストが書ける上限は `max - reserved`。BaseOperation.checkQuota と同じ数）。
   * シェルの表示は percent / isFull を使い、ゲストへは `fs:get_usage` が used / max / reserved だけを配る（T-0354）。
   * `nodes` はノード（ファイル＋フォルダ。stub・ゴミ箱・system/ 込み）の数と、2 段の上限（T-0830）。
   */
  getUsage(): {
    used: number;
    max: number;
    reserved: number;
    percent: number;
    isFull: boolean;
    nodes: { used: number; warn: number; max: number };
  } {
    const used = this.nodeStore.getTotalSize();
    const max = VFS_HARD_LIMITS.MAX_STORAGE_BYTES;
    const reserved = VFS_HARD_LIMITS.SYSTEM_RESERVE_BYTES;
    const percent = Math.min(100, (used / max) * 100);
    const isFull = used >= max;
    const limits = this.getNodeLimits();
    const nodes = { used: this.nodeStore.getNodeCount(), warn: limits.warn, max: limits.max };

    return { used, max, reserved, percent, isFull, nodes };
  }

  async readFile(principal: Principal, path: string, opts: ReadOptions = {}): Promise<string> {
    return this.withBlob(principal, path, (blob) => blob.text(), opts);
  }

  /**
   * 文字として読み、そのときの版も返す（T-0715）。
   * 版は**中身を読みに行く前**に取る。読みに行っている間に誰かが書いても、
   * 「古い中身に新しい版」という組は決して返らない（逆の「新しい中身に古い版」は
   * writeFile の ifVersion が ESTALE で断るだけなので害が無い）。
   */
  async readFileWithVersion(principal: Principal, path: string, opts: ReadOptions = {}): Promise<TextWithVersion> {
    return this.withBlob(principal, path, async (blob, version) => ({ content: await blob.text(), version }), opts);
  }

  /**
   * 実体を Blob（OPFS の File handle）のまま返す。中身は読まない。
   * 🔴 この handle は、ファイルが書き直されると読めなくなる。読んですぐ展開するなら {@link withBlob}、
   * 持ち続けるなら `opts.holder` を付ける（T-0791 / T-0795）。
   */
  async readBlob(principal: Principal, path: string, opts: ReadOptions = {}): Promise<Blob> {
    return this._locateContent(principal, path, opts, async (ref) =>
      ref ? this.contentStore.readBlob(ref, { holder: opts.holder }) : new Blob([]),
    );
  }

  /**
   * 中身を読んで使う（展開する）。`use` が終わるまで、読んでいる版の実体は書き直されても消えない（T-0795）。
   * `text()`／`arrayBuffer()` などで展開する読み手の口。Blob を `use` の外へ持ち出さない。
   * `version` は読んでいる中身の版（中身を読みに行く前に取ってある）。`opts.holder` は見ない。
   */
  async withBlob<T>(
    principal: Principal,
    path: string,
    use: (blob: Blob, version: number) => Promise<T>,
    opts: ReadOptions = {},
  ): Promise<T> {
    return this._locateContent(principal, path, opts, (ref, version) =>
      ref ? this.contentStore.withBlob(ref, (blob) => use(blob, version)) : use(new Blob([]), version),
    );
  }

  /**
   * 読む相手（ノードの `contentRef` とそのときの版）を決め、`open` に渡す。stub は先に実体化する。
   * 🔴 `open` は、ノードを引いたのと**同じ同期区間**で呼ぶ（間に await を置かない）。`open` が最初にする保持
   * （ContentStore の `readBlob({ holder })`／`withBlob`）が、書き手の delete より必ず先に入るようにするため。
   *
   * 中身を開く口はここ 1 つ（T-1432）。記録は「中身は手元に在る」と言うのに鍵が無かったら、記録を実物に合わせて
   * （{@link _demoteMissingContent}）、stub の道からやり直す。錠の中で中身を開く操作（追記・複写）は、
   * 錠を出てこの口を通してからやり直す（BaseOperation の `retryWithContent`）。
   */
  private async _locateContent<T>(
    principal: Principal,
    path: string,
    opts: ReadOptions,
    open: (ref: ContentRef | undefined, version: number) => Promise<T>,
  ): Promise<T> {
    const normPath = this.pathResolver.normalizePath(path);
    const id = this.pathResolver.getIdByPath(normPath);

    if (id === undefined || id === null) throw new VfsError('ENOENT', `File not found: ${normPath}`);
    this.auth.checkNodePermission(principal, id, 'read');

    for (let attempt = 0; ; attempt++) {
      let node = this.nodeStore.getNode(id);
      if (!node) throw new VfsError('ENOENT', `File not found: ${normPath}`);
      if (node.kind !== 'file') throw new VfsError('EISDIR', `Cannot read directory as file: ${normPath}`);

      if (node.meta.syncState === 'stub' && !opts.bypassFetch) {
        if (!this.providerManager) throw new Error(`File is a stub but ProviderManager is not initialized.`);

        const success = await this.providerManager.fetchContent(normPath);
        if (!success) {
          throw new VfsError(
            'ESTUB',
            `Failed to fetch missing content for ${normPath}: ${this.providerManager.explainFetchFailure(normPath)}.`,
          );
        }

        node = this.nodeStore.getNode(id)!;
        if (!node || node.meta.syncState === 'stub')
          throw new Error(`Provider claimed success but file is still a stub.`);
      }

      const ref = node.contentRef;
      try {
        // 実体化のあとの版（実体化は writeFile なので版が上がる）。中身を読む前に取る
        return await open(ref, node.meta.version);
      } catch (e) {
        // 開こうとした鍵が無い。記録を実物に合わせ（stub にする）、stub の道からやり直す。
        // 開いている間に書き直された・stub にされた（その鍵は消えてよい）ときも、いまのノードからやり直す。
        if (!ref || !isContentMissing(e) || e.key !== ref.key) throw e;
        if (attempt >= VfsService.MISSING_CONTENT_RETRIES) throw e;
        const outcome = await this._demoteMissingContent(id, ref);
        if (outcome === 'present') throw e;
        // 中身の欠けは一度に広く起きる。1 件見つけたら、残りも背後で見る（この読みは待たない）
        if (outcome === 'demoted') this._sweepMissingContents();
      }
    }
  }

  /** 「鍵が無い」に当たった読みが、やり直す上限 */
  static readonly MISSING_CONTENT_RETRIES = 3;
  /** 鍵を 1 つずつ見るときに、並べて出す数 */
  static readonly CONTENT_CHECK_BATCH = 64;

  /**
   * 記録を実物に合わせる（T-1432）: ノードは `ref` を指しているのに、その鍵が無い → stub にする（{@link asStub}）。
   * 錠の中で確かめ直す。待っている間に書き直された・stub にされた・動かされた・消されたなら何もしない（'changed'）。
   * 鍵が在るなら何もしない（'present'）。
   * 利用者の操作ではなく、核が事実を記録に写すだけなので、主体は核（読めた者なら誰の読みでも直る）。
   */
  private async _demoteMissingContent(
    id: string,
    ref: ContentRef,
    quiet = false,
  ): Promise<'demoted' | 'changed' | 'present'> {
    if (!this.nodeStore.getNode(id)) return 'changed';
    const path = this.pathResolver.getPathById(id);
    return this.lockManager.acquire(path, async () => {
      const node = this.nodeStore.getNode(id);
      if (!node || node.kind !== 'file' || node.contentRef?.key !== ref.key) return 'changed';
      if (this.pathResolver.getPathById(id) !== path) return 'changed';
      if (await this.contentStore.exists(ref)) return 'present';

      const tx = new VfsTransaction(this.nodeStore, this.pathResolver, this.context.eventBus, SYSTEM_PRINCIPAL);
      tx.put(asStub(node));
      await tx.commit();
      if (!quiet) {
        console.warn(`[VfsService] The contents of ${path} are not on this device (${ref.key}). Marked as a stub.`);
      }
      return 'demoted';
    });
  }

  /** 流れている、残りの突き合わせ（同時に 1 本だけ） */
  private _missingSweep: Promise<void> | null = null;

  /**
   * 鍵の無いノードを 1 件見つけたら、残りも見る（T-1432）。中身の欠けは一度に広く起きるので、最初の 1 件が合図になる。
   * ふだんは何もしない ＝ 鍵の一覧を取る費用は、欠けが見つかった端末だけが、見つかったときに払う（起動のたびには払わない）。
   * 動いている間に流れるので、直すのは 1 件ずつ、錠の中で確かめ直してから（{@link _demoteMissingContent}）。
   * 一覧に無いことだけでは決めない（その鍵を見る）。背後で流し、合図になった読みは待たない。
   * 一覧が取れない・途中で失敗した ときは何も壊れない（残りは、読まれたときに 1 件ずつ直る）。
   */
  private _sweepMissingContents(): void {
    if (this._missingSweep) return;
    this._missingSweep = (async () => {
      try {
        const keys = new Set(await this.contentStore.getAllKeys());
        const suspects: Array<{ id: string; ref: ContentRef }> = [];
        for (const node of this.nodeStore.getAllNodes()) {
          if (node.kind === 'file' && node.contentRef && !keys.has(node.contentRef.key)) {
            suspects.push({ id: node.id, ref: node.contentRef });
          }
        }
        let demoted = 0;
        for (let i = 0; i < suspects.length; i++) {
          if ((await this._demoteMissingContent(suspects[i].id, suspects[i].ref, true)) === 'demoted') demoted++;
          // 数が多いときに、ほかの仕事を止めない
          if (i % 50 === 49) await new Promise((r) => setTimeout(r, 0));
        }
        if (demoted > 0) {
          console.warn(`[VfsService] ${demoted} more file(s) had no contents on this device. Marked as stubs.`);
        }
      } catch (e) {
        console.warn('[VfsService] Could not check the other files against the stored contents:', e);
      } finally {
        this._missingSweep = null;
      }
    })();
  }

  /**
   * ゲストへ渡す読み。Blob（handle）と一緒に、この 1 回ぶんの保持を手放すための券 `hold` を返す（T-0798）。
   * 券は `releaseContent(holder, hold)` に返す。受け取る側は中身を解釈しない。
   * 中身の無いファイルは保持するものが無いので `hold: null`。
   */
  async readBlobHeld(
    principal: Principal,
    path: string,
    holder: string,
    opts: ReadOptions = {},
  ): Promise<{ blob: Blob; hold: string | null }> {
    return this._locateContent(principal, path, opts, async (ref) =>
      ref
        ? { blob: await this.contentStore.readBlob(ref, { holder }), hold: ref.key }
        : { blob: new Blob([]), hold: null },
    );
  }

  /**
   * 渡した handle を手放す。
   * - `hold` なし: 保持者（プロセス）の寿命が尽きた。その保持者に渡した handle を全部手放す（T-0791）。
   * - `hold` あり: 保持者が handle を 1 つ手放した（`readBlobHeld` の券。ゲストが object URL を revoke した。T-0798）。
   * 書き直されて孤児になっていた鍵は、保持者が居なくなったところで消える。
   */
  async releaseContent(holder: string, hold?: string): Promise<void> {
    if (hold === undefined) await this.contentStore.release(holder);
    else await this.contentStore.releaseOne(holder, hold);
  }

  /**
   * 読んで→直して→書く を版の照合で守る（T-0715）。
   * updater が返した文字列を `ifVersion` 付きで書き、その間に誰かが書いていれば（ESTALE）
   * 読み直して updater をやり直す。updater が `null` を返したら書かない（変更なし）。
   * updater の中で投げた例外はそのまま呼んだ側へ（SEARCH が当たらない など）。
   * ファイルが無ければ ENOENT（作るのは writeFile の仕事）。
   */
  async updateFile(
    who: Who,
    path: string,
    updater: (current: string, version: number) => string | null | Promise<string | null>,
    opts: { maxAttempts?: number; system?: boolean } = {},
  ): Promise<UpdateResult> {
    const maxAttempts = Math.max(1, opts.maxAttempts ?? VfsService.UPDATE_MAX_ATTEMPTS);
    let attempts = 0;
    for (;;) {
      attempts++;
      const { content, version } = await this.readFileWithVersion(actorOf(who).principal, path);
      const next = await updater(content, version);
      if (next === null) return { message: `Unchanged ${this.pathResolver.normalizePath(path)}`, version, attempts };
      try {
        const message = await this.writeFile(who, path, next, {
          overwrite: true,
          ifVersion: version,
          system: opts.system,
        });
        return { message, version: version + 1, attempts };
      } catch (err) {
        if (!(isVfsError(err) && err.code === 'ESTALE') || attempts >= maxAttempts) throw err;
        // 誰かが先に書いた。読み直して当て直す
      }
    }
  }

  /** updateFile が ESTALE で読み直す上限。超えたら最後の ESTALE をそのまま投げる */
  static readonly UPDATE_MAX_ATTEMPTS = 8;

  async createStub(who: Who, path: string, meta: Partial<VfsNodeMeta>, opts: StubOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new CreateStubOp(this.context, origin).execute(principal, { path, meta, opts });
  }

  async appendFile(who: Who, path: string, content: string, opts: WriteOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new AppendFileOp(this.context, origin).execute(principal, { path, content, opts });
  }

  async writeFile(
    who: Who,
    path: string,
    content: string | Uint8Array | Blob,
    opts: WriteOptions = {},
  ): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new WriteFileOp(this.context, origin).execute(principal, { path, content, opts });
  }

  async mkdir(who: Who, path: string, opts: MkdirOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new MkdirOp(this.context, origin).execute(principal, { path, opts });
  }

  async deleteFile(who: Who, path: string, opts: DeleteOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new DeleteFileOp(this.context, origin).execute(principal, { path, opts });
  }

  /** ゴミ箱から元の場所（か opts.to）へ戻す。戻した先のパスを返す（T-0470） */
  async restore(who: Who, path: string, opts: RestoreOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new RestoreOp(this.context, origin).execute(principal, { path, opts });
  }

  async rename(who: Who, oldPath: string, newPath: string, opts: RenameOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new RenameOp(this.context, origin).execute(principal, { oldPath, newPath, opts });
  }

  async copyFile(who: Who, srcPath: string, destPath: string, opts: CopyOptions = {}): Promise<string> {
    const { principal, origin } = actorOf(who);
    return new CopyOp(this.context, origin).execute(principal, { srcPath, destPath, opts });
  }

  async setAcl(who: Who, path: string, acl: AccessControlList): Promise<void> {
    const { principal, origin } = actorOf(who);
    return new SetAclOp(this.context, origin).execute(principal, { path, acl });
  }

  /** 部分木に ACL を当てる（書くのは ACL が違うノードだけ）。`opts.except` は歩かない部分木（T-1433） */
  async setAclRecursive(
    who: Who,
    path: string,
    acl: AccessControlList,
    opts: { except?: readonly string[] } = {},
  ): Promise<void> {
    const { principal, origin } = actorOf(who);
    return new SetAclRecursiveOp(this.context, origin).execute(principal, { path, acl, except: opts.except });
  }
}

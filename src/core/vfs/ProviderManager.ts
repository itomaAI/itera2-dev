/**
 * src/core/vfs/ProviderManager.ts
 * Itera OS VFS v2: Sync Provider Routing and Echo Cancellation
 */

import type { VfsEventBus } from './VfsEventBus';
import type { VfsMutation } from './types';
import type { PathResolver } from './PathResolver';

/**
 * プロバイダが申し出る機能（T-0689）。ブリッジが handlers にある関数の有無から導く（別に宣言させない ——
 * 宣言と実装がずれられないように）。核はこれを見て、プロバイダに任せるか自分でやるかを決める。
 */
export interface ProviderCapabilities {
  /** 同じプロバイダの中の改名・移動を向こう側でも動かせる（onMove を持つ）。無ければ核が stub を実体化してから動かす */
  move: boolean;
}

/**
 * 担当プロセスへの道（ProcessManager が満たす）: いま届くか・頼む・知らせる。
 * プロセスの記録と、ゲストへ送る道そのものは、ここからは見えない（T-0912）
 */
export interface ProviderProcesses {
  isReachable(pid: string): boolean;
  request(pid: string, action: string, payload: unknown): Promise<unknown>;
  notify(pid: string, action: string, payload: unknown): void;
}

export interface ProviderInfo {
  mountPath: string;
  pid: string;
  capabilities: ProviderCapabilities;
}

/**
 * その変更の知らせは「マウント表が変わった」（プロバイダが名乗った・外れた。{@link ProviderManager} が出す）で、
 * `paths` のどれかがそのマウントの下に在るか（T-1432）。
 *
 * 同期の下のファイルは、担当のプロバイダが居ないと取り寄せられない（中身が手元に無いファイルの読みは ESTUB で失敗する）。
 * 核はそれを覚えておかない: 失敗は失敗のまま返す。起動のときに読む読み手（設定・登録簿の層）は、プロバイダが名乗る前に
 * 読むことが在るので、この知らせで自分のファイルを読み直す。読み直すかどうかを決めるのは読み手。
 */
export function isMountChangeOver(
  event: Pick<VfsMutation, 'path' | 'changedProperties'>,
  paths: readonly string[],
): boolean {
  if (!Array.isArray(event.changedProperties) || !event.changedProperties.includes('isMountPoint')) return false;
  const mount = event.path;
  return paths.some((p) => mount === '' || p === mount || p.startsWith(`${mount}/`));
}

export class ProviderManager {
  private mounts: Map<string, ProviderInfo> = new Map(); // normalizedPath -> ProviderInfo
  private fetchPromises: Map<string, Promise<boolean>> = new Map();

  private eventBus: VfsEventBus;
  private processes: ProviderProcesses;
  private pathResolver: PathResolver;

  constructor(eventBus: VfsEventBus, processes: ProviderProcesses, pathResolver: PathResolver) {
    this.eventBus = eventBus;
    this.processes = processes;
    this.pathResolver = pathResolver;
    this._bindEventBus();
  }

  isMountPoint(path: string): boolean {
    const normPath = this.pathResolver.normalizePath(path);
    return this.mounts.has(normPath);
  }

  /**
   * 現在登録されている Sync Provider の一覧を返す（読み取り専用）。
   *
   * 用途: ルート全体をマウントする同期デーモンが「自分の管轄外の部分木」を
   * 導出するために使う。除外パスをデーモン側にハードコードすると、
   * マウント構成の変更に追随できずアドホックな設定が増えるため、
   * マウント表を唯一の情報源とする。
   *
   * なお findProviderForPath() は既に最長プレフィックス一致であり、
   * ルートマウント('')はより深いマウントに必ず負ける。本メソッドは
   * その優先規則を、ツリー走査を自前で行うデーモンからも参照可能にするもの。
   */
  listMounts(): ProviderInfo[] {
    return Array.from(this.mounts.values()).map((info) => ({ ...info, capabilities: { ...info.capabilities } }));
  }

  registerProvider(path: string, pid: string, capabilities: Partial<ProviderCapabilities> = {}): void {
    const normPath = this.pathResolver.normalizePath(path);
    const caps: ProviderCapabilities = { move: capabilities.move === true };
    this.mounts.set(normPath, { mountPath: normPath, pid, capabilities: caps });
    console.log(
      `[ProviderManager] Registered Sync Provider: PID '${pid}' at '/${normPath}' (move: ${caps.move ? 'yes' : 'no'})`,
    );
    this._notifyMountChange(normPath);
  }

  unregisterProvider(path: string): void {
    const normPath = this.pathResolver.normalizePath(path);
    this.mounts.delete(normPath);
    console.log(`[ProviderManager] Unregistered Sync Provider at '/${normPath}'`);
    this._notifyMountChange(normPath);
  }

  private _notifyMountChange(path: string): void {
    // UIを強制的に再描画させるためのダミーMUTATEイベントを発行
    this.eventBus.publish({
      type: 'MUTATE',
      nodeId: 'dummy_mount',
      node: null,
      path: path,
      changedProperties: ['isMountPoint'],
      sourcePrincipal: { type: 'system', id: 'kernel' },
      origin: 'kernel',
    });
  }

  findProviderForPath(path: string): ProviderInfo | null {
    const normPath = this.pathResolver.normalizePath(path);
    let longestMatch = '';
    let matchedInfo: ProviderInfo | null = null;

    for (const [mountedPath, info] of this.mounts.entries()) {
      // ルートマウント('')の場合は常にマッチさせる
      if (mountedPath === '' || normPath === mountedPath || normPath.startsWith(mountedPath + '/')) {
        // 空文字の場合は length が 0 なので、他のより深いマウントポイントがあればそちらが優先される
        if (mountedPath === '' && longestMatch !== '') continue;

        if (mountedPath.length >= longestMatch.length) {
          longestMatch = mountedPath;
          matchedInfo = info;
        }
      }
    }
    return matchedInfo;
  }

  /**
   * その担当プロセスが「いま実際に応じられるか」（T-0353）。
   *
   * ★ マウントの登録はプロセスの死では消えない（unregisterProvider を呼ばれたときだけ消える）。
   *   したがって「マウント表に在る」ことは「中身を取りに行ける」ことを意味しない。
   *   実測: local_bridge を kill してもマウント 5 件は registered のまま残り、
   *   file_info は担当が居るかのように見えたまま、read_file だけが
   *   『Failed to fetch missing content』で落ちた。
   *
   * 判定は fetchContent が実際に使う条件そのもの（担当プロセスに届くか。ProcessManager.isReachable）である。
   * 表示と実際の可否が食い違わないよう、条件を 2 か所に書かない。
   */
  isProviderAlive(pid: string): boolean {
    return this.processes.isReachable(pid);
  }

  /**
   * 同じプロバイダの中の改名・移動を、向こう側でも動かすよう担当に頼む（T-0689）。
   * 担当が move を申し出ていない・応じられない・false を返した・例外 → false（「何も変えていない」と読む）。
   * 判定の材料（申し出・生死）はここで揃える。呼ぶ側（VfsService）は true なら実体化を飛ばすだけ。
   */
  async moveContent(oldPath: string, newPath: string): Promise<boolean> {
    const info = this.findProviderForPath(oldPath);
    if (!info || !info.capabilities.move) return false;

    if (!this.processes.isReachable(info.pid)) return false;

    try {
      const res = await this.processes.request(info.pid, 'fs:move_content', { oldPath, newPath });
      return res === true;
    } catch (e) {
      console.warn(`[ProviderManager] Move failed for ${oldPath} -> ${newPath} (falling back to hydration):`, e);
      return false;
    }
  }

  async fetchContent(path: string): Promise<boolean> {
    const info = this.findProviderForPath(path);
    if (!info) return false;

    if (!this.processes.isReachable(info.pid)) return false;

    // 同一パスへの同時フェッチを防止（重複リクエストの排除）
    if (!this.fetchPromises.has(path)) {
      const fetchTask = this.processes
        .request(info.pid, 'fs:resolve_missing', { path })
        .then((res) => res as boolean)
        .catch((e) => {
          console.error(`[ProviderManager] Fetch failed for ${path}:`, e);
          return false;
        })
        .finally(() => {
          this.fetchPromises.delete(path);
        });
      this.fetchPromises.set(path, fetchTask);
    }

    return await this.fetchPromises.get(path)!;
  }

  /**
   * 取り寄せられなかった理由（T-1432）。`fetchContent` が false を返した後に呼ぶ。
   * 材料（担当が居るか・届くか）を持つのはここだけなので、ここで言う。文の途中に置く形（頭は小文字・句点なし）。
   */
  explainFetchFailure(path: string): string {
    const info = this.findProviderForPath(path);
    if (!info) return 'the contents are not on this device, and no sync provider covers this path';
    if (!this.processes.isReachable(info.pid))
      return `the contents are not on this device, and its sync provider (${info.pid}) is not running`;
    return `its sync provider (${info.pid}) did not return the contents`;
  }

  private _bindEventBus(): void {
    this.eventBus.subscribe((mutations) => {
      // 変更を該当するProviderごとに振り分ける
      const routingMap = new Map<string, VfsMutation[]>(); // pid -> mutations

      for (const mutation of mutations) {
        const info = this.findProviderForPath(mutation.path);
        if (!info) continue;

        // ★ OSレベルのエコーキャンセル
        // 変更の発生元（PrincipalのID）がプロバイダのPIDと同じなら、そのプロバイダには通知しない。
        //
        // ★ type は判定に含めない。id の一致のみで判定する。
        //
        // 以前は type === 'app' を条件に含めていた。しかし systemPrivilege: true の
        // デーモンは HostApiRouter の getPrincipal() により { type: 'system', id: pid }
        // となるため、この条件に一致せず、自分自身の書き込みが自分に通知されていた。
        //
        // その結果、同期デーモンがアンカー (system/temp/sync_anchor*.json) を保存する
        // たびに自分の onMutate が発火し、同期すべき変更が何も無くても
        // 「保存 → 自己通知 → 再同期 → 保存」がデバウンス間隔で永久に回り続ける。
        // なお saveAnchor が渡している { silent: true } は AI のイベントログ出力を
        // 抑止するだけのオプションであり (HostApiRouter._checkAndEmitEvent)、
        // Mutation の発行そのものは止めない。ここで止める必要がある。
        //
        // id 空間が衝突しないことは確認済み: OS 共通の Principal 定数は
        // 'kernel' / 'local_user' / 'Itera_AI' であり、プロバイダの pid は
        // プロセスIDであるため、id だけで判定しても他者の変更を取りこぼさない。
        //
        // ★ 見るのは主体の id ではなく、個体の印（origin）（T-0903）。
        // 主体は「何として」（アプリ・役割）で、プロセスの主体はアプリから決まる。同じ同期デーモンの個体が 2 つ
        // 居ると主体は同じになり、主体で比べると、もう片方の書き込みまで自分のものとして捨ててしまう。
        // 印は、プロセスなら pid・エンジンなら id・system と user は主体の id（上の「衝突しない」はそのまま成り立つ）。
        if (mutation.origin === info.pid) {
          continue;
        }

        if (!routingMap.has(info.pid)) {
          routingMap.set(info.pid, []);
        }
        routingMap.get(info.pid)!.push(mutation);
      }

      // 各プロバイダにRPC送信
      for (const [pid, providerMutations] of routingMap.entries()) {
        // ゲスト側の onMutate を発火する。担当に届かなければ（居ない・窓が無い）、何も起きない
        this.processes.notify(pid, 'sync:onMutate', { mutations: providerMutations });
      }
    });
  }
}

/**
 * src/api/HostApiRouter.ts
 * Itera OS v2: Host API Router
 */

import type { HostTransport } from '../ipc/HostTransport';
import type { VfsService } from '../core/vfs/VfsService';
import type { Actor } from '../core/vfs/VfsHandle';
import type { ConfigManager } from '../core/sys/ConfigManager';
import type { VendorCatalog } from '../core/sys/VendorCatalog';
import type { HostReload } from '../core/sys/HostReload';
import type { Turn, TurnContent, TurnMeta } from '../core/state/HistoryManager';
import type { StopOptions } from '../core/control/Engine';
import type { DynamicToolRegistration, ProcessInfo } from './HostApiContract';
import { resolvePrincipal } from './principal';
import { fileDataUrl } from './fileDataUrl';
import { GuestLocalStore } from '../core/sys/GuestLocalStore';
import type { SpawnOptions } from '../shell/windowing/ProcessManager';
import { engineMover, type Mover } from '../shell/windowing/processGate';
import type { CompiledGuest } from '../shell/windowing/GuestCompiler';
import { USER_PRINCIPAL } from '../core/vfs/types';
import { buildChatStatus, buildResetPlan, type ChatStatusInput } from './chatApi';
import { OS_VERSION } from '../config/version';
import { postToBundle, type Caller } from './chatPost';
import type { DeviceStreams } from './DeviceStreams';
import { EngineCalls, type EngineTable } from './EngineCalls';
import { LlmCalls, type LlmEndpointLike } from './LlmCalls';
import { VfsEventFormatter } from '../core/vfs/VfsEventFormatter';
import { buildGuestThemeCss } from '../shell/windowing/guestThemeCss';
import { base64ToBlob, blobToDataUrl, dataUrlToBlob } from '../utils/binary';
// この中では t が transport を指す（register の中の `const t = this.transport`）ので、文の関数は別名にする
import { t as tr } from '../i18n/i18n';

// 依存モジュールのダックタイピング・インターフェース (未実装モジュール用)
export interface IProcessManager {
  spawn(mover: Mover, options: SpawnOptions): Promise<void>;
  kill(mover: Mover, pid: string): boolean;
  /** そのプロセスにだけ知らせる（届かなければ何もしない） */
  notify(pid: string, action: string, payload: unknown): void;
  list(): ProcessInfo[];
  broadcast(eventName: string, payload: any): void;
  captureScreenshot(pid?: string): Promise<string>;
  bootGuest(pid: string): Promise<CompiledGuest>;
  markReady(pid: string): boolean;
  readBlob(path: string, pid: string): Promise<{ blob: Blob; mime: string; hold: string | null }>;
  releaseBlob(hold: string, pid: string): Promise<void>;
  getArgs(pid: string): Record<string, string> | null;
  reportError(pid: string, errorData: any): void;
  processes: Map<string, any>;
  /** プロセスの出来事（`process_killed` は `(pid, proc)`） */
  on?(event: string, callback: Function): void;
  _updateAddressBar(path: string): void;
  declareRoute(path: string, pid?: string): string | null;
}
/** 会話の空にする・切り替える・保存する（SessionManager が満たす。MetaOS.chat の実体。T-0634） */
export interface ISessionManager {
  clearSession(opts: { summary?: string; triggerLlm?: boolean; restoreTools?: boolean }): Promise<{
    archived: boolean;
    sessionId: string;
  }>;
  currentSession(): Promise<{ id: string; title: string; createdAt: number }>;
  listSessions(): Promise<unknown[]>;
  switchSession(id: string): Promise<unknown>;
  exportSessionToDefaultDir(id: string | 'current', principal: unknown): Promise<string | null>;
  importSessionFromVfs(path: string, principal: unknown): Promise<unknown>;
}
export interface IShell {
  _closeMobileDrawers(): void;
  _revealInExplorer?(path: string): boolean;
  _openPath?(path: string, mover: Mover): void;
  getMergedProviders?(): Promise<any[]>;
  /** いま選んでいるモデルの文脈の上限（無ければ null） */
  getContextLimit?(): Promise<number | null>;
  /** 設定（`llm.json` と同じ形）から上流への一組を組み立てる（MetaOS.llm。T-0807） */
  resolveLlm?(config: { model: string; [key: string]: unknown }): Promise<LlmEndpointLike>;
  /** 選べるモデルの一覧（鍵は含まない） */
  listLlmModels?(): Promise<unknown[]>;
  modals: { editor: any; camera: any; audio: any; filePicker?: any };
}
export interface IToolRegistry {
  registerDynamicTool(name: string, sourcePid: string, definition: DynamicToolRegistration): void;
  unregisterDynamicTool(name: string, sourcePid: string): void;
}
/**
 * エンジンの束（core/control/EngineBundle.ts）のうち、ゲストの口が使う分（T-0903）。
 * 会話に置く・起こす・止める・空にする・状態・道具の登録。画面（右の欄）はここからは見えない ——
 * 描くのは束の知らせ（turn_placed・wake_requested）を聞く側。
 */
export interface IEngineBundle {
  /** リセットのあと、この役割のエンジンがすること（申し送りの頭に置く 1 行） */
  readonly afterReset: string;
  post(role: 'user' | 'system', content: TurnContent, meta?: TurnMeta): Promise<Turn>;
  wake(): void;
  stop(options?: StopOptions): void;
  reset(options?: { summary?: string; restoreTools?: boolean }): Promise<unknown>;
  statusInput(): Promise<ChatStatusInput>;
  tools: IToolRegistry;
}

/** 登録簿（層を重ねた値）の口。AppRegistry / FileAssociationResolver が満たす。 */
export interface IRegistryReader {
  getAllApps(): any[];
  getAllServices(): any[];
  updateEntry(kind: 'apps' | 'services', id: string, updates: Record<string, unknown>): Promise<any>;
}
export interface IAssociationReader {
  getAssociations(): any;
}

export interface INavHistory {
  back(mover: Mover): Promise<boolean>;
  forward(mover: Mover): Promise<boolean>;
  state(): { canBack: boolean; canForward: boolean; current: { uri: string; pid: string } | null };
}

export interface RouterDeps {
  vfs: VfsService;
  configManager: ConfigManager;
  navHistory?: INavHistory;
  appRegistry?: IRegistryReader;
  /** 配信物の特権の表（core/sys/PrivilegeTable.ts。T-0904） */
  privileges?: { grants(path: string): boolean } | null;
  associations?: IAssociationReader;
  processManager?: IProcessManager;
  /**
   * そのプロセスが仕えるエンジンの束（T-0903）。chat:*・tools:*・ファイル操作の知らせ（silent: false）の相手。
   * 無い（null）なら chat:* は「Chat is not available.」。
   */
  engineFor?: (pid: string) => IEngineBundle | null;
  /**
   * 束の表（MetaOS.engine。T-0908）: 呼んだプロセスが持っているエンジンを作る・引く・畳む。
   * 無ければ engine:* は「Engines are not available.」。
   */
  engines?: EngineTable | null;
  /** ゲストへ渡しているカメラ・マイクの流れの表（MetaOS.device.openStream。T-0971） */
  deviceStreams?: DeviceStreams | null;
  shell?: IShell;
  /** 会話の一覧・切り替え・保存・読み込み（退避はルートの会話だけが持つ） */
  sessionManager?: ISessionManager;
  /** 同梱の vendor ライブラリの目録（MetaOS.vendor。T-0685） */
  vendorCatalog?: VendorCatalog;
  /** 端末ローカルの小さな状態（MetaOS.storage.local。T-0771）。省くとホストの localStorage で作る */
  guestLocalStore?: GuestLocalStore;
  /** ホストのページの読み直し（MetaOS.host.reload。T-1440）。無ければ「Reload is not available.」 */
  hostReload?: Pick<HostReload, 'request'>;
}

export class HostApiRouter {
  private transport: HostTransport;
  private deps: RouterDeps;

  constructor(transport: HostTransport, deps: RouterDeps) {
    this.transport = transport;
    this.deps = deps;
    this._registerHandlers();
  }

  private _checkAndEmitEvent(sourcePid: string, options: any, type: string, desc: string) {
    // パフォーマンスとノイズ低減のため、デフォルトはログ出力なし(silent: true)とする
    // 明示的に { silent: false } が指定された場合のみイベントログを発行する
    const shouldEmit = options && options.silent === false;
    if (!shouldEmit) return;

    // 知らせる先は、操作したプロセスが仕えるエンジンの会話。置くだけで、起こさない
    const bundle = this.deps.engineFor?.(sourcePid);
    if (!bundle) return;
    const lpml = `<event type="${type}">\n${desc}\n</event>`;
    // 畳まれたエンジンには置けない（断られる）。ファイルの操作そのものは済んでいるので、黙って捨てる
    void bundle.post('system', lpml, { type: 'event_log', trigger_llm: false }).catch(() => {});
  }

  private _registerHandlers() {
    const t = this.transport;
    const d = this.deps;

    // ==========================================
    // 1. File System (fs)
    // ==========================================

    // ヘルパー: 明示的なエンコーディング指定に従って文字列をバイナリに変換する
    const prepareWriteContent = (content: any, encoding?: string): Blob | string | Uint8Array => {
      if (content instanceof Uint8Array || content instanceof Blob) {
        return content;
      }
      if (content instanceof ArrayBuffer) {
        return new Uint8Array(content);
      }

      if (typeof content === 'string') {
        if (encoding === 'base64') {
          return base64ToBlob(content);
        } else if (encoding === 'dataurl') {
          return dataUrlToBlob(content);
        }
      }

      // encodingの指定がない、または対象外の場合はそのまま返す（純粋な文字列として扱う）
      return content;
    };

    // ヘルパー: 送信元PIDからPrincipalを生成する（system 特権の判定は src/api/principal.ts。T-0617）
    const getPrincipal = (sourcePid: string): any =>
      resolvePrincipal(sourcePid, { processManager: d.processManager, privileges: d.privileges });
    // 書き込みは「誰として」で触る（T-0903）: 主体（何として。ACL が見る）＋ 個体の印（どの個体が ＝ pid。
    // 同期のエコー止めと vfs_events が見る）。読みは変更を起こさないので主体だけ
    const getActor = (sourcePid: string): Actor => ({ principal: getPrincipal(sourcePid), origin: sourcePid });
    // 呼んだプロセスと、その主体（会話に置く口・エンジンの口が使う）
    const callerOf = (sourcePid: string): Caller => ({ pid: sourcePid, principal: getPrincipal(sourcePid) });
    // 呼んだプロセスがプロセスを動かすときの「誰が」（T-0912）: そのプロセスが仕えるエンジンとして。
    // 動かせるのは、同じエンジンに仕える仲間と自分だけ（ルートに仕えるプロセスは全部）。判定は関所（ProcessManager）がする
    const moverOf = (sourcePid: string): Mover => {
      const proc = d.processManager?.processes.get(sourcePid);
      if (!proc) throw new Error(`Process [${sourcePid}] not found.`);
      return engineMover(proc.engine, sourcePid);
    };

    t.registerHandler('fs:read', async ({ path, opts }, sourcePid) => {
      const principal = getPrincipal(sourcePid);
      // 文字と一緒に版を返す（MetaOS.fs.update が使う。T-0715）。文字専用
      if (opts && opts.withVersion) {
        if (opts.encoding && opts.encoding !== 'utf8')
          throw new Error('withVersion is for text: do not combine it with encoding.');
        return await d.vfs.readFileWithVersion(principal, path, opts);
      }
      if (opts && opts.encoding) {
        // 展開が終わるまで実体を保持する（途中で書き直されても、読んでいる版を読み切る。T-0795）
        if (opts.encoding === 'binary') {
          return await d.vfs.withBlob(principal, path, async (blob) => new Uint8Array(await blob.arrayBuffer()), opts);
        } else if (opts.encoding === 'base64' || opts.encoding === 'dataurl') {
          // 実体は種別を持たない。種別は resolveUrl と同じ表（拡張子）から付ける（T-0906）
          const dataUrl = await d.vfs.withBlob(principal, path, (blob) => fileDataUrl(blob, path), opts);
          if (opts.encoding === 'dataurl') return dataUrl;
          return dataUrl.split(',')[1] || '';
        }
      }
      return await d.vfs.readFile(principal, path, opts);
    });

    t.registerHandler('fs:write', async ({ path, content, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const finalContent = prepareWriteContent(content, opts?.encoding);
      const res = await d.vfs.writeFile(who, path, finalContent, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'edit',
        items: [{ srcPath: path }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_edited', msg);
      return res;
    });

    t.registerHandler('fs:append', async ({ path, content, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const res = await d.vfs.appendFile(who, path, content, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'edit',
        items: [{ srcPath: path }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_edited', msg);
      return res;
    });

    t.registerHandler('fs:delete', async ({ path, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const res = await d.vfs.deleteFile(who, path, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'delete',
        items: [{ srcPath: path }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_deleted', msg);
      return res;
    });

    // ゴミ箱から元の場所（か opts.to）へ戻す（T-0470）。戻した先のパスを返す
    t.registerHandler('fs:restore', async ({ path, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const dest = await d.vfs.restore(who, path, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'move',
        items: [{ srcPath: path, destPath: dest }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_moved', msg);
      return dest;
    });

    t.registerHandler('fs:rename', async ({ oldPath, newPath, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const res = await d.vfs.rename(who, oldPath, newPath, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'move',
        items: [{ srcPath: oldPath, destPath: newPath }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_moved', msg);
      return res;
    });

    t.registerHandler('fs:copy', async ({ srcPath, destPath, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const res = await d.vfs.copyFile(who, srcPath, destPath, opts);
      const msg = VfsEventFormatter.format({
        actor: `App [${sourcePid}]`,
        action: 'copy',
        items: [{ srcPath, destPath }],
      });
      this._checkAndEmitEvent(sourcePid, opts, 'file_copied', msg);
      return res;
    });

    t.registerHandler('fs:mkdir', async ({ path, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      const res = await d.vfs.mkdir(who, path, opts);
      this._checkAndEmitEvent(sourcePid, opts, 'folder_created', `App [${sourcePid}] created folder: ${path}`);
      return res;
    });

    t.registerHandler('fs:stat', async ({ path }, sourcePid) => d.vfs.stat(getPrincipal(sourcePid), path));
    t.registerHandler('fs:list', async ({ path, opts }, sourcePid) =>
      d.vfs.listFiles(getPrincipal(sourcePid), { path, ...opts }),
    );
    t.registerHandler('fs:exists', async ({ path }, sourcePid) => d.vfs.exists(getPrincipal(sourcePid), path));
    // この端末の VFS の容量（バイト）。素の事実 3 つだけを配る。割合や「満杯か」はゲストが自分で決める（T-0354）。
    // ノードの数と 2 段の上限（nodes）も同じ考えで素の数だけ（T-0830）。
    // パスも中身も漏れないので権限検査は無い。
    t.registerHandler('fs:get_usage', async () => {
      const u = d.vfs.getUsage();
      return {
        used: u.used,
        max: u.max,
        reserved: u.reserved,
        nodes: { used: u.nodes.used, warn: u.nodes.warn, max: u.nodes.max },
      };
    });
    t.registerHandler('fs:get_sync_state', async ({ path }, sourcePid) =>
      d.vfs.getSyncState(getPrincipal(sourcePid), path || ''),
    );

    // MetaOS.fs.resolveUrl の実体。URL ではなく Blob（handle）を返し、ゲストが自分の窓で object URL を作る（T-0770）
    t.registerHandler('fs:read_blob', async ({ path }, sourcePid) => {
      if (!d.processManager) throw new Error('ProcessManager not connected.');
      return d.processManager.readBlob(path, sourcePid);
    });

    // resolveUrl の URL が revoke された。その 1 回ぶんの保持を手放す（T-0798）。対象は送信元のプロセスに渡したぶんだけ
    t.registerHandler('fs:release_blob', async ({ hold }, sourcePid) => {
      if (!d.processManager) throw new Error('ProcessManager not connected.');
      if (typeof hold !== 'string' || !hold)
        throw new Error('fs:release_blob needs the hold returned by fs:read_blob.');
      await d.processManager.releaseBlob(hold, sourcePid);
      return { success: true };
    });

    // 二段起動（T-0770 / T-0784）。ブートストラップが自分の本体を取りに来る／本体のブリッジが load を知らせる。
    // どちらも対象は送信元のプロセスだけ（payload に path は無い）
    t.registerHandler('sys:boot', async (_payload, sourcePid) => {
      if (!d.processManager) throw new Error('ProcessManager not connected.');
      return d.processManager.bootGuest(sourcePid);
    });
    t.registerHandler('sys:ready', async (_payload, sourcePid) => {
      if (!d.processManager) throw new Error('ProcessManager not connected.');
      return d.processManager.markReady(sourcePid);
    });

    // 同梱の vendor ライブラリ（pdf.js など）をゲストへ。ゲストはホストの配置を知らないので名前で引く（T-0685）
    t.registerHandler('vendor:resolve', async ({ name }) => {
      if (!d.vendorCatalog) throw new Error('Vendor catalog not connected.');
      return d.vendorCatalog.resolve(name);
    });
    t.registerHandler('vendor:list', async () => {
      if (!d.vendorCatalog) throw new Error('Vendor catalog not connected.');
      return d.vendorCatalog.list();
    });

    t.registerHandler('fs:get_acl', async ({ path }, sourcePid) => {
      return d.vfs.getAcl(getPrincipal(sourcePid), path);
    });

    t.registerHandler('fs:set_acl', async ({ path, acl, opts }, sourcePid) => {
      const who = getActor(sourcePid);
      if (opts?.recursive) {
        await d.vfs.setAclRecursive(who, path, acl);
      } else {
        await d.vfs.setAcl(who, path, acl);
      }
      this._checkAndEmitEvent(
        sourcePid,
        opts,
        'permission_changed',
        `App [${sourcePid}] changed permissions for: ${path}`,
      );
      return true;
    });

    t.registerHandler('fs:create_stub', async ({ path, meta, opts }, sourcePid) => {
      return await d.vfs.createStub(getActor(sourcePid), path, meta, opts);
    });

    // 新しいSync Provider API
    // capabilities はブリッジが handlers の関数の有無から導いたもの（T-0689）。ゲストが直に書く値ではない
    t.registerHandler('fs:register_provider', async ({ path, capabilities }, sourcePid) => {
      d.vfs.getProviderManager()?.registerProvider(path, sourcePid, capabilities || {});
      return true;
    });

    t.registerHandler('fs:unregister_provider', async ({ path }) => {
      d.vfs.getProviderManager()?.unregisterProvider(path);
      return true;
    });

    // マウント表の読み取り。同期デーモンが「他プロバイダの管轄下」を
    // 導出して自分の同期対象から外すために使う（除外リストのハードコード回避）。
    // 構造情報のみで内容を含まないため読み取り専用で公開する。
    //
    // fail-closed: ProviderManager を参照できない状態で空配列を返すと、
    // 呼び出し側は「他マウントは無い」とみなして他領域を自分の同期対象に
    // 含めてしまう。例外にして呼び出し側のサイクルを中断させる。
    //
    // ※ ミャク楽Agent 側の同名ハンドラは services.json の reservedMountPath
    //    （未登録だが予約済みのマウント）も併せて返すが、itera2-dev の
    //    ServiceManifest には当該フィールドが存在しないため移植していない。
    //    ルートマウントの同期デーモンを追加する場合は、デーモンの登録が
    //    間に合わない起動直後の窓を塞ぐため、先に ServiceManifest の拡張が要る。
    t.registerHandler('fs:list_mounts', async () => {
      const pm = d.vfs.getProviderManager();
      if (!pm) throw new Error('ProviderManager not connected.');
      // registered … マウント表に載っている（この一覧に出る時点で常に true）
      // alive      … その担当プロセスがいま応じられる（T-0353）
      //
      // 🔴 管轄の除外（根をマウントするデーモンが他プロバイダの部分木を避ける処理）は、
      //   alive ではなく **mountPath で判断すること**。相手が一時的に落ちている間に除外を外すと、
      //   取り込みが相手の管轄のディレクトリを削除し、その削除が利用者の実機まで伝播しうる。
      // capabilities … 担当の申し出（move: 同じプロバイダ内の改名を向こう側でも動かせる。T-0689）
      return pm.listMounts().map((m) => ({ ...m, registered: true, alive: pm.isProviderAlive(m.pid) }));
    });

    // ==========================================
    // 2. Chat (chat) — 会話の基本操作（T-0634）
    //   append / wake / stop / reset / status と、会話の一覧・切り替え・保存・読み込み。
    //   ai.ask / ai.task / ai.log / ai.stop は guest_bridge.js の側で append / stop の薄皮として組む
    //   （ホストに `ai:*` を残して二重に実装しない）。規則は chatApi.ts（純関数）。
    //   権限は従来の ai:* と同じ（ゲストに閉じない）。遠隔の相手の認証は中継するデーモンの責任。
    //   相手は、呼んだプロセスが仕えるエンジンの束（engineFor）。右の欄には触らない ——
    //   描くのは束の知らせ（turn_placed・wake_requested）を聞く側（EventOrchestrator）。T-0903
    // ==========================================
    const bundleOf = (pid: string): IEngineBundle => {
      const bundle = d.engineFor?.(pid);
      if (!bundle) throw new Error('Chat is not available.');
      return bundle;
    };

    t.registerHandler('chat:append', async ({ role, content, opts }, sourcePid) => {
      // 添付の門 → 計画 → 束に置く、は chatPost.ts（MetaOS.engine の取っ手の append と同じ手順）
      return postToBundle(d.vfs, bundleOf(sourcePid), callerOf(sourcePid), { role, content, opts });
    });

    t.registerHandler('chat:wake', async (_payload, sourcePid) => {
      // 未読が無ければ、評価が loop_stop(idle) を出して終わる
      bundleOf(sourcePid).wake();
      return true;
    });

    t.registerHandler('chat:stop', async (_payload, sourcePid) => {
      d.engineFor?.(sourcePid)?.stop({ by: { kind: 'app', pid: sourcePid } });
      return true;
    });

    t.registerHandler('chat:reset', async ({ opts }, sourcePid) => {
      const bundle = bundleOf(sourcePid);
      const plan = buildResetPlan(opts, sourcePid, bundle.afterReset);
      // LLM が応答できない状態（文脈の溢れ）でも効くように、busy は見ない。走っている束は見捨てる（会話は退避される）。
      // 起こさない: 止めたあとは利用者が次に発言するまで起きない（Engine の設計）。申し送りは置くだけで、次の発言で読まれる
      return await bundle.reset({ summary: plan.summary, restoreTools: plan.restoreTools });
    });

    t.registerHandler('chat:status', async (_payload, sourcePid) => {
      return buildChatStatus(await bundleOf(sourcePid).statusInput());
    });

    // そのプロセスにだけ通知する（返事を RPC で待たせないものの道: MetaOS.llm の文字・MetaOS.engine の知らせ）。
    // 送るのは関所（ProcessManager）。相手に届かなければ（もう居ない・窓が無い）何もしない
    const sendTo = (pid: string, action: string, payload: unknown): void => {
      d.processManager?.notify(pid, action, payload);
    };

    // LLM を 1 回呼ぶ口（MetaOS.llm。T-0807）。会話もエンジンも通らない。
    // 開始はすぐ返し、文字・終了・失敗は呼んだプロセスにだけ通知する（ゲストの RPC は 150 秒で切れるため）。
    const llmCalls = new LlmCalls({
      resolveLlm: async (config) => {
        if (!d.shell?.resolveLlm) throw new Error('The LLM is not available.');
        return d.shell.resolveLlm(config);
      },
      vfs: d.vfs,
      send: sendTo,
    });
    // プロセスが終わったら、その呼び出しを止める（上流への接続を残さない）
    d.processManager?.on?.('process_killed', (pid: string) => llmCalls.abortAll(pid));

    t.registerHandler('llm:start', async (payload, sourcePid) => {
      return { id: llmCalls.start(sourcePid, getPrincipal(sourcePid), payload).id };
    });
    t.registerHandler('llm:abort', async ({ id }, sourcePid) => ({ aborted: llmCalls.abort(sourcePid, id) }));
    t.registerHandler('llm:models', async () => (d.shell?.listLlmModels ? await d.shell.listLlmModels() : []));

    // アプリが自分のエンジンを作って動かす口（MetaOS.engine。T-0908）。実体は EngineCalls.ts。
    //   動詞と規則は chat:* と同じ。相手は「呼んだプロセスが持っているエンジン」（id で指す。持ち主でなければ、無いのと同じ答え）。
    //   文字・ターンの終わり・止まった理由などは、持ち主のプロセスにだけ engine:event で通知する。
    const engineCalls = d.engines ? new EngineCalls({ engines: d.engines, vfs: d.vfs, send: sendTo }) : null;
    const engineApi = (): EngineCalls => {
      if (!engineCalls) throw new Error('Engines are not available.');
      return engineCalls;
    };
    t.registerHandler('engine:create', async ({ spec }, sourcePid) => engineApi().create(callerOf(sourcePid), spec));
    t.registerHandler('engine:append', async ({ id, role, content, opts }, sourcePid) =>
      engineApi().append(callerOf(sourcePid), id, { role, content, opts }),
    );
    t.registerHandler('engine:wake', async ({ id }, sourcePid) => engineApi().wake(callerOf(sourcePid), id));
    t.registerHandler('engine:stop', async ({ id }, sourcePid) => engineApi().stop(callerOf(sourcePid), id));
    t.registerHandler('engine:reset', async ({ id, opts }, sourcePid) =>
      engineApi().reset(callerOf(sourcePid), id, opts),
    );
    t.registerHandler('engine:status', async ({ id }, sourcePid) => engineApi().status(callerOf(sourcePid), id));
    t.registerHandler('engine:turns', async ({ id }, sourcePid) => engineApi().turns(callerOf(sourcePid), id));
    t.registerHandler('engine:save', async ({ id, path }, sourcePid) =>
      engineApi().save(callerOf(sourcePid), id, path),
    );
    t.registerHandler('engine:dispose', async ({ id }, sourcePid) => engineApi().dispose(callerOf(sourcePid), id));
    t.registerHandler('engine:list', async (_payload, sourcePid) => engineApi().list(callerOf(sourcePid)));

    t.registerHandler('chat:sessions', async () => {
      if (!d.sessionManager) throw new Error('Chat is not available.');
      const [current, saved] = await Promise.all([d.sessionManager.currentSession(), d.sessionManager.listSessions()]);
      return { current, saved };
    });

    t.registerHandler('chat:switch_session', async ({ id }) => {
      if (!d.sessionManager) throw new Error('Chat is not available.');
      if (typeof id !== 'string' || !id) throw new Error('chat.switchSession: id is required');
      return await d.sessionManager.switchSession(id);
    });

    t.registerHandler('chat:save_session', async ({ id }, sourcePid) => {
      if (!d.sessionManager) throw new Error('Chat is not available.');
      const target = typeof id === 'string' && id ? id : 'current';
      return await d.sessionManager.exportSessionToDefaultDir(target, getPrincipal(sourcePid));
    });

    t.registerHandler('chat:load_session', async ({ path }, sourcePid) => {
      if (!d.sessionManager) throw new Error('Chat is not available.');
      if (typeof path !== 'string' || !path) throw new Error('chat.loadSession: path is required');
      return await d.sessionManager.importSessionFromVfs(path, getPrincipal(sourcePid));
    });

    // ==========================================
    // 3. System & Process (sys)
    // ==========================================
    t.registerHandler('sys:spawn', async ({ path, opts }, sourcePid) => {
      if (!d.processManager) return false;

      // 呼んだプロセスが仕えるエンジンとして起こす（T-0912）: 起こしたプロセスはそのエンジンに仕え、
      // 名指しした個体が居れば、動かせる相手のときだけ再開・起こし直しになる（ほかは関所が断る）
      const spawnOptions: any = { path };
      if (opts?.pid) spawnOptions.pid = opts.pid;
      if (opts?.type) spawnOptions.type = opts.type;
      if (opts?.show !== undefined) spawnOptions.show = opts.show;
      if (opts?.forceReload !== undefined) spawnOptions.forceReload = opts.forceReload;
      if (opts?.args) spawnOptions.args = opts.args;

      await d.processManager.spawn(moverOf(sourcePid), spawnOptions);
      if (spawnOptions.show !== false && d.shell) d.shell._closeMobileDrawers();
      return true;
    });

    t.registerHandler('sys:kill', async ({ pid }, sourcePid) =>
      d.processManager ? d.processManager.kill(moverOf(sourcePid), pid) : false,
    );
    t.registerHandler('sys:ps', async () => (d.processManager ? d.processManager.list() : []));
    t.registerHandler('sys:info', async (_, sourcePid) => {
      if (!d.processManager) return null;
      const p = d.processManager.processes.get(sourcePid);
      // osVersion: ゲストが OS の版を読む口（T-0910）。画面の下の帯と同じ値
      return p ? { pid: p.pid, path: p.path, type: p.type, state: p.state, osVersion: OS_VERSION } : null;
    });
    t.registerHandler('sys:broadcast', async ({ eventName, payload }) => {
      if (d.processManager) d.processManager.broadcast(eventName, payload);
      return true;
    });
    t.registerHandler('sys:capture', async ({ pid }) => {
      if (!d.processManager) throw new Error('ProcessManager not connected');
      return await d.processManager.captureScreenshot(pid);
    });

    // ★ V2 新機能: 起動引数の取得
    t.registerHandler('sys:get_args', async (_, sourcePid) => {
      if (!d.processManager) return null;
      return d.processManager.getArgs(sourcePid);
    });

    t.registerHandler('sys:get_providers', async () => {
      if (!d.shell || !d.shell.getMergedProviders) return [];
      return await d.shell.getMergedProviders();
    });

    // 設定の口（T-0431）。ゲストが system/config/*.json を直接読み書きすると、
    //   1. 層（system/config → user/config）の規則をゲストごとに写すことになり、
    //   2. 配信の層に書いてしまい OS 更新のたびに戻る（itera2 で実際に起きた）。
    // 併合と差分書きは ConfigManager が 1 か所で持つ。ゲストはこの口だけを使う。
    // 🔴 credentials は渡さない（鍵の置き場。ゲストが読む筋合いは無い）。
    // 🔴 分類があるかどうかはここで決めない（T-0553）。以前は「控えにあるか」で断っていたため、
    //    起動時に読まない分類（既定以外）は、その回のうちにファイルが書かれるまで読めなかった。
    //    在否は ConfigManager が層を探して答え（無ければ {}）、名前の検めもそこで行う（パスを組むのはそこなので）。
    const GUEST_CONFIG_DENY = new Set(['credentials']);
    const guestConfigCategory = (raw: unknown): string => {
      const category = typeof raw === 'string' ? raw.trim() : '';
      if (GUEST_CONFIG_DENY.has(category)) {
        throw new Error(`Config category not available to apps: ${JSON.stringify(raw)}`);
      }
      return category;
    };
    t.registerHandler('sys:get_config', async ({ category }) => {
      const key = guestConfigCategory(category);
      const value = await d.configManager.ensure(key);
      return value === undefined ? {} : JSON.parse(JSON.stringify(value));
    });
    t.registerHandler('sys:update_config', async ({ category, updates }) => {
      const key = guestConfigCategory(category);
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        throw new Error('updates must be an object');
      }
      await d.configManager.update(key, updates);
      return JSON.parse(JSON.stringify(d.configManager.get(key)));
    });
    // 端末ローカルの小さな状態の口（T-0771）。ホストは「利用者の設定（層・同期される）」と
    // 「端末ごとの見え方（localStorage・同期されない）」を分けて持っている。ゲストには前者の口しか無く、
    // アプリが後者を localStorage で直接持っていた（同一オリジンに頼る書き方。別オリジンでは SecurityError）。
    // 置き場はアプリごとに 1 件の JSON。どのアプリかは送信元のプロセスの記録から（引数で受けると他のアプリの袋が見える）。
    // 同じアプリの個体（名前を付けて起こしたもの・枝番のもの）は同じ袋を見る（T-0903）。
    const localStore = d.guestLocalStore ?? new GuestLocalStore();
    const bagOf = (pid: string): string => d.processManager?.processes.get(pid)?.app ?? pid;
    t.registerHandler('storage:local_get', async ({ key }, sourcePid) => localStore.get(bagOf(sourcePid), key));
    t.registerHandler('storage:local_set', async ({ key, value }, sourcePid) => {
      localStore.set(bagOf(sourcePid), key, value);
      return true;
    });
    t.registerHandler('storage:local_remove', async ({ key }, sourcePid) => {
      localStore.remove(bagOf(sourcePid), key);
      return true;
    });
    t.registerHandler('storage:local_keys', async (_, sourcePid) => localStore.keys(bagOf(sourcePid)));

    // 起動中のアプリがテーマを取り直す口（T-0539）。theme_changed を受けたブリッジが呼ぶ。
    // 起動時の焼き込み（GuestCompiler）と同じ関数で作る。
    t.registerHandler('sys:get_theme_css', async () => buildGuestThemeCss());

    // 登録簿の口（T-0447）。設定と同じ理由 —— ゲストが system/registry/*.json を直接読み書きすると
    // 層の規則を写すことになり、書けば配信の層へ落ちて OS 更新で戻る（設定アプリのサービス切り替えで実際に起きうる）。
    // 重ねるのも書き先を決めるのも AppRegistry が 1 か所で持つ。
    // adapters.json は渡さない（層を認めていない。config_layers.ts）。
    const clone = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    t.registerHandler('sys:get_registry', async ({ name }) => {
      switch (name) {
        case 'apps':
          if (!d.appRegistry) throw new Error('AppRegistry not connected');
          return clone(d.appRegistry.getAllApps());
        case 'services':
          if (!d.appRegistry) throw new Error('AppRegistry not connected');
          return clone(d.appRegistry.getAllServices());
        case 'associations':
          if (!d.associations) throw new Error('FileAssociationResolver not connected');
          return clone(d.associations.getAssociations());
        default:
          throw new Error(`Unknown registry: ${JSON.stringify(name)}`);
      }
    });
    t.registerHandler('sys:update_registry', async ({ name, id, updates }) => {
      if (name !== 'apps' && name !== 'services') {
        throw new Error(`Registry ${JSON.stringify(name)} cannot be updated through this call`);
      }
      if (!d.appRegistry) throw new Error('AppRegistry not connected');
      if (typeof id !== 'string' || !id) throw new Error("'id' is required.");
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        throw new Error('updates must be an object');
      }
      return clone(await d.appRegistry.updateEntry(name, id, updates));
    });

    t.registerHandler('sys:report_error', async (payload, sourcePid) => {
      if (d.processManager) {
        d.processManager.reportError(sourcePid, payload);
      }
      return true;
    });

    // ==========================================
    // 4. Host UI & Native (host)
    // ==========================================
    t.registerHandler('host:open_editor', async ({ path }) => {
      if (!d.shell || !d.shell.modals.editor) return false;
      const content = await d.vfs.readFile(USER_PRINCIPAL, path);
      d.shell.modals.editor.open(path, content);
      d.shell._closeMobileDrawers();
      return true;
    });
    t.registerHandler('host:reveal_in_explorer', async ({ path }) => {
      if (!d.shell || !d.shell._revealInExplorer) return false;
      if (typeof path !== 'string' || !path) throw new Error("'path' is required.");
      // 存在しないパスは「木に無い」として false を返す（例外にしない。呼ぶ側が判断する）
      return d.shell._revealInExplorer(path.replace(/^\/+|\/+$/g, ''));
    });
    // 関連付けのアプリで開く（metaos://open/… と同じ経路。T-0344）。
    // ゲストは「何で開くか」を知らなくてよい。開けなかったときはホストが通知で見せる。
    // 関連付けのアプリを起こすときは、呼んだプロセスが仕えるエンジンとして（T-0912）
    t.registerHandler('host:open_path', async ({ path }, sourcePid) => {
      if (!d.shell || !d.shell._openPath) throw new Error('open is not available.');
      if (typeof path !== 'string' || !path) throw new Error("'path' is required.");
      d.shell._openPath(path.replace(/^\/+|\/+$/g, ''), moverOf(sourcePid));
      return true;
    });
    t.registerHandler('host:notify', async ({ message, type, duration }) => {
      if (window.AppUI) window.AppUI.notify(message, type, duration);
      return true;
    });
    t.registerHandler('host:copy', async ({ text }) => {
      await navigator.clipboard.writeText(text);
      return true;
    });
    t.registerHandler('host:open_url', async ({ url }) => {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    });
    t.registerHandler('host:show_open_dialog', async ({ options }) => {
      if (!d.shell || !d.shell.modals.filePicker) return null;
      return await d.shell.modals.filePicker.open(options);
    });
    t.registerHandler('host:show_save_dialog', async ({ options }) => {
      if (!d.shell || !d.shell.modals.filePicker) return null;
      return await d.shell.modals.filePicker.openSave(options);
    });

    // ゲストの申告（自分の画面の URL）。nav.declare が正式名。host.updateAddressBar は互換（非推奨）で同じ handler（T-0453）
    // 当てるのは呼び出し元（sourcePid）であって前面ではない（T-0619）
    const declare = async ({ path }: { path: string }, sourcePid: string) => {
      if (!d.processManager) return false;
      return d.processManager.declareRoute(String(path || ''), sourcePid) !== null;
    };
    t.registerHandler('host:address_bar', declare);
    t.registerHandler('nav:declare', declare);
    // 戻る・進む: 記録した場所（URI）を、呼んだプロセスが仕えるエンジンとして開く（T-0912）
    t.registerHandler('nav:back', async (_payload, sourcePid) =>
      d.navHistory ? d.navHistory.back(moverOf(sourcePid)) : false,
    );
    t.registerHandler('nav:forward', async (_payload, sourcePid) =>
      d.navHistory ? d.navHistory.forward(moverOf(sourcePid)) : false,
    );
    t.registerHandler('nav:state', async () =>
      d.navHistory ? d.navHistory.state() : { canBack: false, canForward: false, current: null },
    );

    t.registerHandler('host:show_message_box', async ({ options }) => {
      if (window.AppUI) {
        return await window.AppUI.showMessageBox(options);
      }
      return null;
    });
    t.registerHandler('host:show_loading', async ({ message }) => {
      if (window.AppUI) window.AppUI.showLoading(message);
      return true;
    });
    t.registerHandler('host:hide_loading', async () => {
      if (window.AppUI) window.AppUI.hideLoading();
      return true;
    });
    // ホームへ: 呼んだプロセスが仕えるエンジンから見たホームの個体（ルートに仕えるプロセスなら、いまのホーム。T-0912）
    t.registerHandler('host:go_home', async (_payload, sourcePid) => {
      if (!d.processManager) return false;
      const homePath = d.configManager.homePath();
      await d.processManager.spawn(moverOf(sourcePid), { path: homePath, show: true });
      if (d.shell) d.shell._closeMobileDrawers();
      return true;
    });
    // ホストのページの読み直しを頼む（T-1440）。受けるか・いつ読み直すかは core/sys/HostReload.ts が決める
    t.registerHandler('host:reload', async ({ opts }, sourcePid) => {
      if (!d.hostReload) throw new Error('Reload is not available.');
      const engine = d.processManager?.processes.get(sourcePid)?.engine ?? null;
      return d.hostReload.request({ pid: sourcePid, engine }, opts);
    });

    // ==========================================
    // 5. Network (net)
    // ==========================================
    const prepareFetchOptions = async (url: string, options: any) => {
      let targetUrl = url;
      const fetchOpts: RequestInit = {
        method: options?.method || 'GET',
        headers: options?.headers || {},
      };

      if (options?.body) {
        // Uint8Array や Blob などのバイナリデータは JSON.stringify せずにそのまま送る
        if (options.body instanceof Uint8Array || options.body instanceof Blob || options.body instanceof ArrayBuffer) {
          fetchOpts.body = options.body;
        } else if (typeof options.body === 'object') {
          fetchOpts.body = JSON.stringify(options.body);
        } else {
          fetchOpts.body = options.body;
        }
      }

      if (options?.credentialId) {
        const netConf = d.configManager.get('network');
        if (options.useProxy && !netConf?.allowCredentialsWithProxy) {
          throw new Error('Security Error: Cannot use public proxy with credentials.');
        }
        // credentials は既定の分類ではないので、起動時には読まれていない。ensure で層から読む（T-0553）
        const creds = (await d.configManager.ensure('credentials')) || {};
        const cred = creds[options.credentialId];
        if (!cred) throw new Error(`Credential ID '${options.credentialId}' not found.`);
        if (cred.type === 'query') {
          targetUrl += `${targetUrl.includes('?') ? '&' : '?'}${encodeURIComponent(cred.key)}=${encodeURIComponent(cred.value)}`;
        } else if (cred.type === 'header') {
          (fetchOpts.headers as any)[cred.key] = cred.value;
        }
      }

      if (options?.useProxy) {
        const proxyPrefix = d.configManager.get('network')?.proxyUrl || 'https://corsproxy.io/?';
        targetUrl = `${proxyPrefix}${encodeURIComponent(targetUrl)}`;
      }
      return { targetUrl, fetchOpts };
    };

    t.registerHandler('net:fetch', async ({ url, options }) => {
      const { targetUrl, fetchOpts } = await prepareFetchOptions(url, options);
      const res = await fetch(targetUrl, fetchOpts);

      const resHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        resHeaders[key] = value;
      });

      const responseObj: any = {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        headers: resHeaders,
        data: null,
      };

      const responseType = options?.responseType || 'text';
      if (responseType === 'json') {
        responseObj.data = await res.json();
      } else if (responseType === 'dataURL') {
        const blob = await res.blob();
        responseObj.data = await blobToDataUrl(blob);
      } else if (responseType === 'arraybuffer' || responseType === 'binary') {
        const arrayBuffer = await res.arrayBuffer();
        responseObj.data = new Uint8Array(arrayBuffer);
      } else {
        responseObj.data = await res.text();
      }
      return responseObj;
    });

    t.registerHandler('net:download', async ({ url, destPath, options }, sourcePid) => {
      // V1のハックを維持：巨大ファイルをIPCで送らず、Host側でフェッチしてBlobを直接VFS（OPFS）に書き込む
      const { targetUrl, fetchOpts } = await prepareFetchOptions(url, options);
      const res = await fetch(targetUrl, fetchOpts);
      if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
      const blob = await res.blob();
      // 書くのは呼び手の principal（T-0617）。以前は USER で書いていたため、同期デーモンが
      // スタブの中身をここで取り寄せると、AI の領域（agent-only）では USER に書く権限が無く
      // 「Failed to fetch missing content」で落ちた。system 特権のデーモンは system で書く。
      await d.vfs.writeFile(getActor(sourcePid), destPath, blob, {
        overwrite: true,
        // 実体化のときに元の日付を保つための口（T-0351）
        meta: options?.meta,
      });
      return { path: destPath, size: blob.size };
    });

    t.registerHandler('net:oauth', async ({ providerId, authUrl, instructions }) => {
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      if (window.AppUI) {
        const res = await window.AppUI.showMessageBox({
          title: providerId,
          message: instructions || tr('oauth.pasteToken', { provider: providerId }),
          type: 'question',
          prompt: { defaultValue: '' },
          buttons: [
            { label: tr('common.cancel'), value: null, style: 'normal', isCancel: true },
            { label: tr('oauth.saveToken'), value: 'save', style: 'primary', isDefault: true },
          ],
        });

        const token = res?.value;
        if (token && token !== 'cancel' && token.trim()) {
          // 控えの値を直接いじらない（update が「変わったか」を旧値と比べるので）。起動直後でも層から読む（T-0553）
          const creds = { ...((await d.configManager.ensure('credentials')) || {}) };
          creds[providerId] = {
            type: 'header',
            key: 'Authorization',
            value: `Bearer ${token.trim()}`,
          };
          await d.configManager.update('credentials', creds);
          return true;
        }
      }
      return false;
    });

    // ==========================================
    // 6. Device & Hardware (dev)
    // ==========================================
    t.registerHandler('dev:location', async ({ options }) => {
      return new Promise((resolve, reject) => {
        if (!navigator.geolocation) return reject(new Error('Geolocation not supported.'));
        navigator.geolocation.getCurrentPosition(
          (pos) =>
            resolve({
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: pos.coords.accuracy,
            }),
          (err) => reject(new Error(err.message)),
          options,
        );
      });
    });

    t.registerHandler('dev:vibrate', async ({ pattern }) => {
      if (navigator.vibrate) return navigator.vibrate(pattern);
      return false;
    });

    t.registerHandler('dev:photo', async ({ options }) => {
      if (!d.shell || !d.shell.modals.camera) {
        throw new Error('Camera modal is not available in the shell.');
      }
      return await d.shell.modals.camera.open(options);
    });

    t.registerHandler('dev:audio', async ({ options }) => {
      if (!d.shell || !d.shell.modals.audio) {
        throw new Error('Audio modal is not available in the shell.');
      }
      return await d.shell.modals.audio.open(options);
    });

    // カメラ・マイクの流れをゲストへ渡す口（MetaOS.device.openStream / listDevices。T-0971）。実体は DeviceStreams.ts。
    // ゲストは opaque origin で、自分では getUserMedia できない（ブラウザが断る）。ホストが取り、RTCPeerConnection で渡す。
    // 相手は「呼んだプロセスが開いた流れ」だけ（id で指す。他のプロセスの流れは、無いのと同じ答え）。
    const deviceStreams = (): DeviceStreams => {
      if (!d.deviceStreams) throw new Error('Device streams are not available in this host.');
      return d.deviceStreams;
    };
    // プロセスが終わったら、その流れを終える（機器と接続を残さない）
    d.processManager?.on?.('process_killed', (pid: string) => d.deviceStreams?.closeAll(pid));

    t.registerHandler('dev:devices', async () => deviceStreams().listDevices());
    t.registerHandler('dev:stream_open', async (payload, sourcePid) => deviceStreams().open(sourcePid, payload));
    t.registerHandler('dev:stream_answer', async ({ id, sdp }, sourcePid) => {
      await deviceStreams().answer(sourcePid, id, sdp);
      return { ok: true };
    });
    t.registerHandler('dev:stream_close', async ({ id }, sourcePid) => ({
      closed: deviceStreams().close(sourcePid, id),
    }));
    t.registerHandler('dev:stream_grab', async ({ id, options }, sourcePid) =>
      deviceStreams().grabFrame(sourcePid, id, options),
    );

    // ==========================================
    // 7. Dynamic Tools (tools)
    // ==========================================
    t.registerHandler('tools:register', async (payload, sourcePid) => {
      // 道具は、登録したプロセスが仕えるエンジンの台帳に入る。同じ名前の道具がそのエンジンからもう見えていれば、
      // 台帳が断る（ToolNameTakenError。ゲストの MetaOS.tools.register が失敗する）。
      // 定義を会話に置くのも台帳と束（まだ渡していない定義のときだけ。T-0912 段 3）—— ゲストが自分で流す必要は無い
      d.engineFor?.(sourcePid)?.tools.registerDynamicTool(payload.name, sourcePid, payload);
      return true;
    });
    t.registerHandler('tools:unregister', async ({ name }, sourcePid) => {
      d.engineFor?.(sourcePid)?.tools.unregisterDynamicTool(name, sourcePid);
      return true;
    });
  }
}

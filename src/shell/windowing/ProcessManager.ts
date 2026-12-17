/**
 * src/shell/windowing/ProcessManager.ts
 * Itera OS v2: Process and Iframe Manager
 */

import type { VfsService } from '../../core/vfs/VfsService';
import type { AppRegistry } from '../../core/sys/AppRegistry';
import type { ConfigManager } from '../../core/sys/ConfigManager';
import { USER_PRINCIPAL } from '../../core/vfs/types';
import { GuestCompiler, typedBlob } from './GuestCompiler';
import type { CompiledGuest } from './GuestCompiler';
import { GuestBoot, bootstrapHtml } from './guestBoot';
import { guestAllow, guestSandbox, isSameOriginFrame } from './guestSandbox';
import { GUEST_SAME_ORIGIN_SWITCH } from '../../config/guest_origin_policy';
import { resolveRelativePath } from '../../utils/path';
import { t } from '../../i18n/i18n';
import { declaredRoute } from './declaredRoute';
import { choosePid, resolveApp } from './processIdentity';
import { ROOT_ENGINE_ID } from '../../core/control/Engine';
import { MAX_APPS_ROOT, MAX_APPS_SUB } from '../../config/engine_limits';
import { OS_MOVER, USER_MOVER, ProcessRefusedError, canMove, type Mover } from './processGate';

export interface Process {
  /** どの個体か。名前空間は OS に 1 つ（IPC の宛先・道具の組・変更の個体の印） */
  pid: string;
  /** 何のアプリか（processIdentity.ts）。VFS の主体・特権・端末ごとの記録はここから決まる */
  app: string;
  /** 仕えるエンジンの id（既定はルート。起こした者から引き継ぐ）。言づてと道具の登録の行き先 */
  engine: string;
  path: string;
  type: 'app' | 'daemon';
  state: 'foreground' | 'background' | 'running';
  iframe: HTMLIFrameElement;
  /** 二段起動の記録（compile の結果と、本体の load の待ち合わせ） */
  boot: GuestBoot;
  lastActiveTime: number;
  args?: Record<string, string>;
  currentUri: string;
}

/**
 * 「現在の場所」（T-0453）。前面のアプリと、そのアプリが申告した URI。
 * ブラウザに倣った 3 層のうち OS が持つ唯一の正: ①場所（ここ）／②アドレスバー（表示）／③履歴（記録）。
 * ②③はシェルの側で 'current_route_changed' を購読する。ProcessManager は履歴を知らない。
 */
export interface CurrentRoute {
  pid: string;
  uri: string;
}

/** ホストの窓が読む 1 行（listForHost）。ゲストには渡さない */
export interface HostProcessRow {
  pid: string;
  /** 何のアプリか（登録簿の id。モニタは名前とアイコンをこれで引く） */
  app: string;
  /** 仕えるエンジンの id（持ち主） */
  engine: string;
  path: string;
  type: 'app' | 'daemon';
  state: 'foreground' | 'background' | 'running';
}

export interface SpawnOptions {
  /** 個体に付ける名前。省けばホストが振る（アプリの id。埋まっていれば枝番） */
  pid?: string;
  /**
   * 仕えるエンジンの id（OS・利用者が起こすとき。省けばルート。起こし直しで元の仕え先を保つための欄）。
   * エンジンが起こすものは、この欄に関係なく、そのエンジンに仕える
   */
  engine?: string;
  path: string;
  type?: 'app' | 'daemon';
  show?: boolean;
  forceReload?: boolean;
  args?: Record<string, string>;
  currentUri?: string;
}

/**
 * ゲストの spawn(path, { args }) は URI に引数が出ないので、値が全部 文字列／数／真偽 なら `?` に写す（T-0453）。
 * 履歴から戻ったときに同じ引数で開けるようにするため。物や配列（pick の items など）は写せないので、そのときは path だけ。
 * path が既に `?` を持つときは触らない。
 */
export function queryFromArgs(path: string, args?: Record<string, unknown>): string {
  if (!args || /[?#]/.test(path)) return '';
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return '';
    q.set(k, String(v));
  }
  const str = q.toString();
  return str ? `?${str}` : '';
}

/**
 * path に付いた `?query` を args へ移す（T-0542）。`#hash` は path に残す。
 * ゲストが `nav.declare('?view=history')` で場所を申告すると、プロセスの path は `x.html?view=history` になる。
 * それをそのまま起動し直す（アドレスバーの再読み込み・ゲストの `spawn('x.html?a=1')`）と、
 * コンパイラは blob URL に query を付けていた（Firefox では開けない）うえ、query の中身はゲストに届かなかった。
 * query の値は args より優先する（申告された場所が、起動したときの引数より新しい）。
 */
export function moveQueryToArgs(
  path: string,
  args?: Record<string, string>,
): { path: string; args?: Record<string, string> } {
  const hashIdx = path.indexOf('#');
  const beforeHash = hashIdx === -1 ? path : path.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : path.slice(hashIdx);
  const qIdx = beforeHash.indexOf('?');
  if (qIdx === -1) return { path, args };
  const fromQuery = Object.fromEntries(new URLSearchParams(beforeHash.slice(qIdx + 1)));
  return { path: beforeHash.slice(0, qIdx) + hash, args: { ...(args || {}), ...fromQuery } };
}

/** 起こすのを断った（窓の上限）。起こす前に投げるので、何も変わっていない */
export class SpawnRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpawnRefusedError';
  }
}

/**
 * ゲストへ送る道（HostTransport が満たす）。ゲスト宛ての要求と知らせは、これを持つ ProcessManager だけが出す（T-0912）
 */
export interface GuestChannel {
  invokeGuest(pid: string, action: string, payload: unknown, targetWindow: Window): Promise<unknown>;
  sendEvent(pid: string, action: string, payload: unknown, targetWindow: Window): void;
}

export class ProcessManager {
  private vfs: VfsService;
  private compiler: GuestCompiler;
  private appRegistry: AppRegistry;
  private configManager: ConfigManager;
  private channel: GuestChannel | null;
  public processes: Map<string, Process> = new Map();
  public currentRoute: CurrentRoute | null = null;
  /**
   * ゲストをホストと同一オリジンで起動するか（T-0838）。人がホストの画面で切り替える。
   * メモリにだけ持つ —— ホストを読み直せば必ず false（opaque）に戻る。保存しないのは、同一オリジンのゲストが
   * 保存先を書き換えて「読み直しても外れたまま」にできないようにするため。
   */
  private guestSameOrigin = false;
  private events: Record<string, Function[]> = {};
  private els: Record<string, HTMLElement | null> = {};

  constructor(
    vfs: VfsService,
    appRegistry: AppRegistry,
    configManager: ConfigManager,
    channel: GuestChannel | null = null,
  ) {
    this.vfs = vfs;
    this.appRegistry = appRegistry;
    this.configManager = configManager;
    this.channel = channel;
    this.compiler = new GuestCompiler();
    this._initElements();
    this._bindEvents();
  }

  on(event: string, callback: Function): void {
    if (!this.events[event]) this.events[event] = [];
    this.events[event].push(callback);
  }

  private _initElements(): void {
    this.els = {
      APPS_CONTAINER: document.getElementById('apps-container'),
      BG_CONTAINER: document.getElementById('background-processes'),
      LOADER: document.getElementById('preview-loader'),
      BTN_HOME: document.getElementById('btn-home'),
      BTN_REFRESH: document.getElementById('btn-refresh'),
      ADDRESS_BAR: document.getElementById('preview-address-bar'),
    };
  }

  private _bindEvents(): void {
    if (this.els.BTN_REFRESH) {
      this.els.BTN_REFRESH.onclick = () => {
        let targetProc = Array.from(this.processes.values()).find((p) => p.state === 'foreground');
        if (targetProc) {
          this.spawn(USER_MOVER, {
            pid: targetProc.pid,
            engine: targetProc.engine,
            path: targetProc.path,
            type: targetProc.type,
            show: true,
            forceReload: true,
            args: targetProc.args,
            currentUri: targetProc.currentUri,
          });
        } else {
          const homePath = this.configManager.homePath();
          this.spawn(USER_MOVER, { path: homePath, show: true, forceReload: true });
        }
      };
    }
    if (this.els.BTN_HOME) {
      this.els.BTN_HOME.onclick = () => {
        const homePath = this.configManager.homePath();
        this.spawn(USER_MOVER, { path: homePath, show: true });
      };
    }
  }

  /** パスの短いハッシュ（djb2・8 桁の 16 進）。野良アプリの pid を一意にするためのもの */
  static shortHash(text: string): string {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /** 何のアプリか・どのエンジンに仕えるか・どの個体か を決める（規則は processIdentity.ts） */
  private _resolveProcessInfo(options: SpawnOptions, mover: Mover) {
    const basePath = options.path.split(/[?#]/)[0];

    // 野良アプリ（登録簿に無く、名前も付けられなかった）のアプリの id。
    // 英数以外を _ に潰すだけだと日本語パスが全部同じ id になるので、パスのハッシュを添える。
    const safeName = basePath
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .slice(-40);
    const strayApp = `app_${safeName}_${ProcessManager.shortHash(basePath)}`;

    const identity = resolveApp(basePath, options.pid || strayApp, this.appRegistry, () =>
      this.configManager.homePath(),
    );
    const type: 'app' | 'daemon' = options.type || identity.defaultType;
    // エンジンが起こすものは、そのエンジンに仕える。OS・利用者は、仕える先を指せる（省けばルート）
    const engine = mover.kind === 'engine' ? mover.engine : options.engine || ROOT_ENGINE_ID;
    const pid = choosePid(options.pid, identity.app, engine, this.processes);

    // デーモンは強制的に非表示、アプリは未指定なら表示(true)
    const show = type === 'daemon' ? false : options.show !== false;

    return { pid, app: identity.app, engine, type, show };
  }

  /**
   * プロセスを起動、またはバックグラウンドにあるアプリをフォアグラウンドに引き出す（動かす口。T-0912）。
   * `mover` は「誰が」。居る個体への再開・起こし直しは、その個体を動かせる者だけ（規則は processGate.ts）。
   * 動かせない相手なら、何も変えずに ProcessRefusedError
   */
  async spawn(mover: Mover, options: SpawnOptions): Promise<void> {
    const { path: rawPath, forceReload = false, args: rawArgs, currentUri } = options;
    const { pid, app, engine, type, show } = this._resolveProcessInfo(options, mover);

    const uri = currentUri || `metaos://run/${rawPath}${queryFromArgs(rawPath, rawArgs)}`;
    // 起動に使う path には query を残さない（T-0542）
    const { path, args } = moveQueryToArgs(rawPath, rawArgs);
    const existingProc = this.processes.get(pid);
    if (existingProc && !canMove(mover, existingProc)) {
      throw new ProcessRefusedError(existingProc, 'resume or restart');
    }

    if (existingProc && existingProc.iframe) {
      // 厳密なパス一致ではなくベースパスの一致でResumeを判定する（引数だけの変化を許容）
      const isExactBasePathMatch = existingProc.path.split(/[?#]/)[0] === path.split(/[?#]/)[0];

      if (!forceReload && isExactBasePathMatch && existingProc.type === type) {
        console.log(`[ProcessManager] Resume [${pid}] -> ${path}`);
        existingProc.path = path;
        existingProc.args = args;
        existingProc.currentUri = uri;

        if (show) {
          this._focusApp(pid);
          this.setCurrentRoute({ pid, uri: existingProc.currentUri });
        }

        if (this.events['process_resumed']) {
          this.events['process_resumed'].forEach((cb) => cb(existingProc, mover));
        }

        if (existingProc.iframe.contentWindow) {
          const evtMsg = {
            protocol: 'itera:ipc:v2',
            type: 'event',
            id: 'resume_' + Date.now(),
            source: 'host',
            target: pid,
            action: 'route_changed',
            payload: { path, args },
            error: null,
          };
          existingProc.iframe.contentWindow.postMessage(evtMsg, '*');
        }
        return;
      }
    }

    // 窓の上限（engine_limits.ts）。ルート以外のエンジンは押し出さず、越えるなら起こす前に断る（ルートは下で、古いものを閉じる）。
    // 同じ pid の、同じエンジンに仕える窓を起こし直すだけなら増えないので数えない
    if (type === 'app' && engine !== ROOT_ENGINE_ID) {
      const replaces = existingProc?.type === 'app' && existingProc.engine === engine;
      const windows = this._appsServing(engine).length;
      if (!replaces && windows >= MAX_APPS_SUB) {
        throw new SpawnRefusedError(
          `Engine "${engine}" already has ${windows} app windows (limit ${MAX_APPS_SUB}). Close one first.`,
        );
      }
    }

    // 新規起動または強制リロード。表示するなら前面は新しい起動が取るので、kill に前面を渡させない
    // （渡させると、前面のホームを起動し直すときに kill がホームを別に起こし、iframe が 2 つになる。T-0838 で見つけた）
    this._kill(pid, mover, { refocus: !show });

    if (show && this.els.LOADER) {
      this.els.LOADER.classList.remove('hidden');
    }

    try {
      // 本体の compile は iframe の生成と並行に始める。ゲストのブートストラップが sys:boot で結果を取りに来る（T-0770）
      const boot = new GuestBoot(this.compiler.compile(this.vfs, path, pid, args));

      const iframe = document.createElement('iframe');
      iframe.id = `proc-${pid}`;
      iframe.name = pid;
      // ゲストはホストと同一オリジンではない（旗の意味は guestSandbox.ts）。人が境界を外している間だけ同一オリジン（T-0838）
      iframe.setAttribute('sandbox', guestSandbox(this.guestSameOrigin, GUEST_SAME_ORIGIN_SWITCH));
      iframe.allow = guestAllow();

      if (type === 'app') {
        iframe.className = 'absolute inset-0 w-full h-full border-none bg-app transition-opacity duration-300';
        iframe.style.opacity = '0';
        iframe.style.pointerEvents = 'none';
        iframe.style.zIndex = '1';
        if (this.els.APPS_CONTAINER) this.els.APPS_CONTAINER.appendChild(iframe);
      } else {
        if (this.els.BG_CONTAINER) this.els.BG_CONTAINER.appendChild(iframe);
      }

      this.processes.set(pid, {
        pid,
        app,
        engine,
        path,
        type,
        state: type === 'app' ? 'background' : 'running',
        iframe,
        boot,
        lastActiveTime: Date.now(),
        args,
        currentUri: uri,
      });

      if (type === 'app') this._enforceLRU();

      // 先にフォアグラウンド/バックグラウンドの状態を確定させる
      if (show) {
        this._focusApp(pid);
        this.setCurrentRoute({ pid, uri });
      }

      // 状態が確定した後にイベントを発行する
      if (this.events['process_spawned']) {
        this.events['process_spawned'].forEach((cb) => cb(this.processes.get(pid), mover));
      }

      // 1 段目（ブートストラップ）を置き、本体の文書が load する（sys:ready）まで待つ。
      // compile の失敗はゲストの画面にも出る（sys:boot の応答）が、ホストでも知らせる
      iframe.srcdoc = bootstrapHtml(pid);
      await this._awaitReady(pid, boot);
      await boot.body;

      // 待っている間に kill／起動し直しで別の起動に置き換わっていたら、この起動のことは何も言わない
      if (this.processes.get(pid)?.boot !== boot) return;
      console.log(`[ProcessManager] Spawned [${pid}] (Type:${type}, Show:${show}) -> ${path}`);
    } catch (e) {
      console.error(`[ProcessManager] Spawn error (${pid}):`, e);
      if (type === 'app' && window.AppUI) {
        window.AppUI.notify(t('process.launchFailed', { path }), 'error');
      }
    } finally {
      if (show && this.els.LOADER) {
        setTimeout(() => {
          this.els.LOADER!.classList.add('hidden');
        }, 200);
      }
    }
  }

  private _focusApp(targetPid: string): void {
    const targetProc = this.processes.get(targetPid);
    if (!targetProc || targetProc.type !== 'app') return;

    for (const [pid, proc] of this.processes.entries()) {
      if (proc.type === 'app' && proc.state === 'foreground' && pid !== targetPid) {
        proc.state = 'background';
        proc.iframe.style.opacity = '0';
        proc.iframe.style.pointerEvents = 'none';
        proc.iframe.style.zIndex = '1';
      }
    }

    targetProc.state = 'foreground';
    targetProc.lastActiveTime = Date.now();
    targetProc.iframe.style.opacity = '1';
    targetProc.iframe.style.pointerEvents = 'auto';
    targetProc.iframe.style.zIndex = '10';
    // 前面が替わったことを知らせる（集中モードの自動の入り／出に使う。T-0641）
    if (this.events['foreground_changed']) {
      this.events['foreground_changed'].forEach((cb) => cb(targetProc));
    }
  }

  /** そのエンジンに仕える窓（type が app のプロセス） */
  private _appsServing(engine: string): Process[] {
    return Array.from(this.processes.values()).filter((p) => p.type === 'app' && p.engine === engine);
  }

  /** ルートに仕える窓が上限を越えたら、背景の古いものから閉じる（ほかのエンジンに仕える窓は、数えも閉じもしない） */
  private _enforceLRU(): void {
    const apps = this._appsServing(ROOT_ENGINE_ID);
    if (apps.length > MAX_APPS_ROOT) {
      const bgApps = apps.filter((p) => p.state === 'background');
      if (bgApps.length > 0) {
        bgApps.sort((a, b) => a.lastActiveTime - b.lastActiveTime);
        const oldest = bgApps[0];
        console.log(`[ProcessManager] LRU limit reached. Killing oldest app: ${oldest.pid}`);
        this._kill(oldest.pid, OS_MOVER);
      }
    }
  }

  /**
   * プロセスを終わらせる（動かす口。T-0912）。`mover` は「誰が」。居なければ false。
   * 動かせない相手なら、何も変えずに ProcessRefusedError（規則は processGate.ts）
   */
  kill(mover: Mover, pid: string): boolean {
    const proc = this.processes.get(pid);
    if (!proc) return false;
    if (!canMove(mover, proc)) throw new ProcessRefusedError(proc, 'kill');
    return this._kill(pid, mover);
  }

  /**
   * 終わらせる本体（判定の内側。ProcessManager 自身の片付け —— 起こし直しの前・窓の押し出し・全部の起こし直し —— は
   * ここを直に呼ぶ）。`by` は誰が終わらせたか（知らせ process_killed に載り、記録に残る）。
   * 前面のアプリだったときは、残りのアプリかホームへ前面を渡す。
   * `refocus: false` は「前面は呼び手が決める」（spawn が同じ pid を表示つきで起動し直すとき）。
   */
  private _kill(pid: string, by: Mover, opts: { refocus?: boolean } = {}): boolean {
    if (!this.processes.has(pid)) return false;
    const refocus = opts.refocus !== false;

    const proc = this.processes.get(pid)!;

    // 起動の途中なら、待っている spawn を解く。資源の object URL はゲストの文書と一緒に消える（ホストに台帳は無い）
    proc.boot.abandon();

    if (proc.iframe) {
      proc.iframe.remove();
    }

    this.processes.delete(pid);

    // このプロセスに渡した VFS の実体（compile の資産・fs:read_blob）の handle を手放す（T-0791）。
    // 書き直されて孤児になっていた鍵は、保持者が居なくなればここで消える。失敗は起動時の fsck が拾う
    void this.vfs.releaseContent(pid).catch((e) => console.warn(`[ProcessManager] releaseContent(${pid})`, e));

    if (this.events['process_killed']) {
      this.events['process_killed'].forEach((cb) => cb(pid, proc, by));
    }

    if (proc.state === 'foreground' && refocus) {
      const apps = Array.from(this.processes.values()).filter((p) => p.type === 'app');
      if (apps.length > 0) {
        apps.sort((a, b) => b.lastActiveTime - a.lastActiveTime);
        this._focusApp(apps[0].pid);
        this.setCurrentRoute({ pid: apps[0].pid, uri: apps[0].currentUri });
      } else {
        const homePath = this.configManager.homePath();
        this.spawn(OS_MOVER, { path: homePath, show: true });
      }
    }

    console.log(`[ProcessManager] Killed [${pid}]`);
    return true;
  }

  /** 次に起動するゲストを同一オリジンにするか（T-0838） */
  isGuestSameOrigin(): boolean {
    return this.guestSameOrigin;
  }

  /** いま同一オリジンの旗で動いているゲスト（iframe そのものを見る） */
  sameOriginPids(): string[] {
    return Array.from(this.processes.values())
      .filter((p) => isSameOriginFrame(p.iframe))
      .map((p) => p.pid);
  }

  /**
   * ゲストとホストの境界を外す／戻す（T-0838）。走っているゲストを全部その旗で起動し直す ——
   * sandbox は次に文書を読み込んだときから効くので、旗を変えただけでは走っている文書は変わらない。
   * 戻すときも全部起動し直す（残すと、そのゲストは戻した後もホストに届く）。
   * ホストの実行環境に仕込まれたもの（差し替えられた関数など）はこれでは消えない。消すのはホストの再読み込み。
   */
  async setGuestSameOrigin(on: boolean): Promise<void> {
    if (on && !GUEST_SAME_ORIGIN_SWITCH)
      throw new Error('[ProcessManager] Same-origin guests are not available in this build.');
    this.guestSameOrigin = on;
    await this.restartAll();
    if (this.events['guest_origin_changed']) {
      this.events['guest_origin_changed'].forEach((cb) => cb(on));
    }
  }

  /**
   * 走っているゲストを全部起動し直す。前面のアプリは最後に（先に消すと別のアプリかホームへ前面が移るため）。
   * 人の切り替え（setGuestSameOrigin）の実体なので、外には出さず、利用者として起こし直す
   */
  private async restartAll(): Promise<void> {
    // ルート以外のエンジンに仕えるプロセスは、起こし直さずに終わらせる。そのエンジンは、持ち主（辿ればルートに仕える
    // プロセス）が起こし直された時点で畳まれる（EngineManager）ので、起こし直すと、畳まれたエンジンに仕えるものが出来る。
    // 先に終わらせるのは、前面がそれだったときに、前面を残るアプリへ渡しておくため
    for (const p of Array.from(this.processes.values())) {
      if (p.engine !== ROOT_ENGINE_ID) this._kill(p.pid, USER_MOVER);
    }
    const procs = Array.from(this.processes.values());
    const front = procs.find((p) => p.state === 'foreground');
    const order = [...procs.filter((p) => p !== front), ...(front ? [front] : [])];
    await Promise.all(
      order.map((p) =>
        this.spawn(USER_MOVER, {
          pid: p.pid,
          engine: p.engine,
          path: p.path,
          type: p.type,
          show: p === front,
          forceReload: true,
          args: p.args,
          currentUri: p.currentUri,
        }),
      ),
    );
  }

  reportError(pid: string, errorData: any): void {
    const proc = this.processes.get(pid);
    if (!proc) return;
    if (this.events['process_error']) {
      this.events['process_error'].forEach((cb) => cb(proc, errorData));
    }
  }

  broadcast(eventName: string, payload: any): void {
    for (const proc of this.processes.values()) {
      if (proc.iframe && proc.iframe.contentWindow) {
        const msg = {
          protocol: 'itera:ipc:v2',
          type: 'event',
          id: 'bcast_' + Date.now(),
          source: 'host',
          target: proc.pid,
          action: eventName,
          payload: payload,
          error: null,
        };
        proc.iframe.contentWindow.postMessage(msg, '*');
      }
    }
  }

  /** そのプロセスの窓（居ない・窓が無いときは null） */
  private _windowOf(pid: string): Window | null {
    const proc = this.processes.get(pid);
    return proc && proc.iframe && proc.iframe.contentWindow ? proc.iframe.contentWindow : null;
  }

  /**
   * いま届くか（居て、窓が在る）。「登録が在る」とは別のこと ——
   * 同期プロバイダの「いま応じられるか」も、道具を持つプロセスが居るかも、これを訊く（条件を 2 か所に書かない。T-0353）
   */
  isReachable(pid: string): boolean {
    return this.channel !== null && this._windowOf(pid) !== null;
  }

  /**
   * 頼む: そのプロセスに要求を送り、答えを待つ（道具の呼び出し・同期プロバイダへの要求）。
   * 関所は通すだけで、誰が頼んだかを見ない —— 頼んでよいかを知っているのは呼び手の側（道具の台帳・マウントの表）。
   * 届かなければ失敗
   */
  async request(pid: string, action: string, payload: unknown): Promise<unknown> {
    const win = this._windowOf(pid);
    if (!this.channel || !win) throw new Error(`[ProcessManager] Process '${pid}' is not reachable.`);
    return this.channel.invokeGuest(pid, action, payload, win);
  }

  /** 知らせる: そのプロセスにだけ送る（返事は待たない）。届かなければ何もしない */
  notify(pid: string, action: string, payload: unknown): void {
    const win = this._windowOf(pid);
    if (this.channel && win) this.channel.sendEvent(pid, action, payload, win);
  }

  /**
   * そのプロセスの中でコードを走らせ、戻り値を返す（動かす口。T-0912）。`mover` は「誰が」。
   * 動かせない相手なら、何も送らずに ProcessRefusedError（規則は processGate.ts）。届かなければ失敗
   */
  async evalIn(mover: Mover, pid: string, code: string): Promise<unknown> {
    const proc = this.processes.get(pid);
    if (proc && !canMove(mover, proc)) throw new ProcessRefusedError(proc, 'run code in');
    return this.request(pid, 'eval_js', { code });
  }

  list(): any[] {
    return Array.from(this.processes.values()).map((proc) => ({
      pid: proc.pid,
      path: proc.path,
      type: proc.type,
      state: proc.state,
    }));
  }

  /**
   * ホストの窓（プロセスモニタ）が読む口（T-0916）。list() に、何のアプリか（app: 登録簿を引く鍵）と
   * 仕えるエンジン（engine: 持ち主）を添えたもの。
   * list() はゲストに渡る形（sys:ps の `{ pid, path, type, state }`）なので、そちらには足さない
   */
  listForHost(): HostProcessRow[] {
    return Array.from(this.processes.values()).map((proc) => ({
      pid: proc.pid,
      app: proc.app,
      engine: proc.engine,
      path: proc.path,
      type: proc.type,
      state: proc.state,
    }));
  }

  getArgs(pid: string): Record<string, string> | null {
    const proc = this.processes.get(pid);
    return proc ? proc.args || null : null;
  }

  /**
   * 画面を撮る。pid を渡せばそのプロセスを、省略すれば前面のアプリを撮る（T-0350）。
   * 背景のアプリも撮れる（前面/背景は z-index で分けているだけで、描画は生きている）。
   * timeoutMs は重い画面のための逃げ道。既定 30 秒
   * （実測: 14,976 ノードの画面で 18.6 秒かかった。もとの 15 秒では足りない）。
   */
  async captureScreenshot(pid?: string, timeoutMs: number = 30000): Promise<string> {
    let targetPid = pid;
    if (!targetPid) {
      const fg = Array.from(this.processes.values()).find((p) => p.state === 'foreground');
      if (fg) targetPid = fg.pid;
    }

    if (!targetPid) throw new Error('No foreground process to capture.');

    const proc = this.processes.get(targetPid);
    if (proc && proc.type === 'daemon') {
      throw new Error(`Cannot capture a daemon (it has no visible window): ${targetPid}`);
    }
    if (!proc || !proc.iframe || !proc.iframe.contentWindow) {
      throw new Error(`Process ${targetPid} not found or has no iframe.`);
    }

    return new Promise((resolve, reject) => {
      const iframe = proc.iframe;
      const handler = (e: MessageEvent) => {
        if (e.data.type === 'SCREENSHOT_RESULT' && e.data.pid === targetPid) {
          window.removeEventListener('message', handler);
          const parts = e.data.data.split(',');
          resolve(parts.length > 1 ? parts[1] : parts[0]);
        } else if (e.data.type === 'SCREENSHOT_ERROR' && e.data.pid === targetPid) {
          window.removeEventListener('message', handler);
          reject(new Error(e.data.message));
        }
      };

      window.addEventListener('message', handler);

      setTimeout(() => {
        window.removeEventListener('message', handler);
        reject(
          new Error(
            `Screenshot timeout after ${Math.round(timeoutMs / 1000)}s (${targetPid}). ` +
              `The guest did not answer. Heavy screens can exceed this; retry with a larger timeout.`,
          ),
        );
      }, timeoutMs);

      iframe.contentWindow!.postMessage({ action: 'CAPTURE' }, '*');
    });
  }

  /**
   * 本体の文書の load（`sys:ready`）を待つ。起動の失敗・kill でも解ける。
   * 時間切れは警告だけ（以前の入口の load の待ちと同じ 10 秒。重い本体や外部資源で遅れることがある）
   */
  private async _awaitReady(pid: string, boot: GuestBoot, timeoutMs: number = 10000): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        console.warn(`[ProcessManager] Guest did not report ready within ${timeoutMs}ms: ${pid}`);
        resolve();
      }, timeoutMs);
    });
    try {
      await Promise.race([boot.ready, timeout]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** ゲストの `sys:boot`（ブートストラップ）。そのプロセスの本体（compile の結果）を返す */
  async bootGuest(pid: string): Promise<CompiledGuest> {
    const proc = this.processes.get(pid);
    if (!proc) throw new Error(`Process [${pid}] not found.`);
    return proc.boot.body;
  }

  /** ゲストの `sys:ready`（本体の文書の load）。spawn の待ち合わせを解く */
  markReady(pid: string): boolean {
    const proc = this.processes.get(pid);
    if (!proc) return false;
    proc.boot.markReady();
    return true;
  }

  /**
   * 「現在の場所」を書き換える唯一の口（T-0453）。呼ぶのは spawn（新規・resume の show）・kill 後の切替・ゲストの申告（host:address_bar / nav:declare）。
   * 同じ場所なら何もしない。変わったらアドレスバーを描き、'current_route_changed' を発する（シェルの履歴はこれを購読する）。
   */
  public setCurrentRoute(route: CurrentRoute): void {
    const prev = this.currentRoute;
    if (prev && prev.pid === route.pid && prev.uri === route.uri) return;
    this.currentRoute = { pid: route.pid, uri: route.uri };
    this._updateAddressBar(route.uri);
    if (this.events['current_route_changed']) {
      this.events['current_route_changed'].forEach((cb) => cb(this.currentRoute, prev));
    }
  }

  /**
   * ゲストの申告（自分の画面の URL を伝える）。
   * 🔴 当てるのは**呼び出し元**の app（`pid`）であって、前面のアプリではない（T-0619）。
   * 以前は前面を探して書き換えていたので、背面の Explorer が `vfs_mutation` のたびに名乗り直すと、
   * 前面にある別のアプリの path に `?path=…` が付き、Explorer 自身のクエリは消えた。
   * 呼び出し元が前面なら「現在の場所」を更新する（履歴に積まれる）。背面なら、その pid の path / currentUri の
   * 記録だけを更新し、場所も履歴も触らない（前面に戻ったとき・再起動のときにその場所が使われる）。
   * `pid` を省けば従来どおり前面の app（シェルの内部からの呼び出し用）。
   * path が '?' / '#' で始まれば base に付け足す。`metaos://<intent>/<path>` の完全な URI なら intent とパスに分けて受ける
   * （そのまま前置すると `metaos://run/metaos://run/…` と二重になり、path も `metaos://…` になって resume 判定と相対パスが狂う。T-0468）。
   * 戻り値は新しい URI（当てる app が無ければ null。daemon からの申告も null）。
   */
  public declareRoute(path: string, pid?: string): string | null {
    const target = pid
      ? this.processes.get(pid)
      : Array.from(this.processes.values()).find((p) => p.type === 'app' && p.state === 'foreground');
    if (!target || target.type !== 'app') return null;
    const next = declaredRoute(target, path);
    target.path = next.path;
    target.currentUri = next.uri;
    if (target.state === 'foreground') {
      this.setCurrentRoute({ pid: target.pid, uri: target.currentUri });
    }
    return target.currentUri;
  }

  /** アドレスバーの表示だけ（②）。場所は変えない。場所を変えるのは setCurrentRoute */
  public _updateAddressBar(uri: string): void {
    if (this.els.ADDRESS_BAR) {
      (this.els.ADDRESS_BAR as HTMLInputElement).value = uri;
    }
  }

  /**
   * ゲストの `fs:read_blob`（`MetaOS.fs.resolveUrl` の実体）。VFS の実体を読まずに Blob（OPFS の File の handle）で返す。
   * object URL はゲストが自分の窓で作る —— ホストが作った URL はゲストから読めない（opaque origin）し、寿命の管理も要らなくなる。
   * 相対パスはそのプロセスの入口からの相対（`./x.png` `../x.png` `/x.png`）。
   * `hold` は、この 1 回ぶんの保持を手放すための券（ゲストが URL を revoke したら {@link releaseBlob} に返す。T-0798）。
   */
  async readBlob(requestPath: string, pid: string): Promise<{ blob: Blob; mime: string; hold: string | null }> {
    const proc = this.processes.get(pid);
    if (!proc) throw new Error(`Process [${pid}] not found.`);

    const basePath = proc.path.split(/[?#]/)[0];
    const currentDir = basePath.includes('/') ? basePath.substring(0, basePath.lastIndexOf('/')) : '';

    let absPath = requestPath;
    if (requestPath.startsWith('./') || requestPath.startsWith('../') || requestPath.startsWith('/')) {
      absPath = resolveRelativePath(currentDir, requestPath);
    }

    // 解決はユーザー権限で行う（セキュリティ確保のため）
    if (!this.vfs.exists(USER_PRINCIPAL, absPath)) {
      throw new Error(`File not found: ${absPath}`);
    }

    const mime = this.compiler.getMimeType(absPath);
    // handle はそのプロセスが持ち続ける（object URL を作る）。保持者として名乗る（T-0791）
    const { blob, hold } = await this.vfs.readBlobHeld(USER_PRINCIPAL, absPath, pid);
    return { blob: typedBlob(blob, mime), mime, hold };
  }

  /**
   * ゲストの `fs:release_blob`。`readBlob` で渡した handle を 1 つ手放す（ゲストがその object URL を revoke した。T-0798）。
   * 手放せるのは自分に渡されたぶんだけ（保持者 ＝ pid）。居ないプロセスからの要求は何もしない（kill が全部手放している）。
   */
  async releaseBlob(hold: string, pid: string): Promise<void> {
    if (!this.processes.has(pid)) return;
    await this.vfs.releaseContent(pid, hold);
  }
}

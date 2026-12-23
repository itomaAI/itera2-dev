/**
 * src/shell/core/SystemBootstrapper.ts
 * Itera OS v2: System Bootstrapper and DI Container
 */

// VFS Subsystem
import { NodeStore } from '../../core/vfs/NodeStore';
import { ContentStore } from '../../core/vfs/ContentStore';
import { PathResolver } from '../../core/vfs/PathResolver';
import { VfsEventBus } from '../../core/vfs/VfsEventBus';
import { VfsService } from '../../core/vfs/VfsService';
import { VfsInitializer } from '../../core/vfs/VfsInitializer';
import { AGENT_PRINCIPAL } from '../../core/vfs/types';
import { USER_ACTOR } from '../../core/vfs/VfsHandle';
import { configLayersOf, localeLayersOf, registryLayersOf } from '../../core/sys/GuestPaths';
import { rootIconsFor } from '../panels/nodeOrder';

// System Core & State
import { ConfigManager } from '../../core/sys/ConfigManager';
import { VendorCatalog, vendorHrefOf } from '../../core/sys/VendorCatalog';
import { AppRegistry } from '../../core/sys/AppRegistry';
import { PrivilegeTable } from '../../core/sys/PrivilegeTable';
import { FileAssociationResolver } from '../../core/sys/FileAssociationResolver';
import { HistoryManager } from '../../core/state/HistoryManager';
import { HistoryStore } from '../../core/state/HistoryStore';
import { SystemLogger } from '../../core/state/SystemLogger';

// Control & Cognitive
import { ToolRegistry } from '../../core/control/ToolRegistry';
import { ToolExecutionRecorder } from '../../core/control/ToolExecutionRecorder';
import { ROOT_ENGINE_ID } from '../../core/control/Engine';
import { createEngineBundle } from '../../core/control/EngineBundle';
import { EngineManager } from '../services/EngineManager';
import { DeviceStreamIndicator } from '../media/DeviceStreamIndicator';
import { FrameGrabber } from '../media/frameGrabber';
import { createEngineProcesses } from '../windowing/engineProcesses';
import { OS_MOVER, type Mover } from '../windowing/processGate';
import type { ToolShell } from '../../core/control/ToolContext';
import { Translator } from '../../core/cognitive/Translator';
import { registerBasicTools } from '../../core/control/tools/basic_tools';
import { registerFSTools } from '../../core/control/tools/fs_tools';
import { registerSearchTools } from '../../core/control/tools/search_tools';
import { registerSysTools } from '../../core/control/tools/sys_tools';
import { registerUITools } from '../../core/control/tools/ui_tools';

// Windowing & IPC
import { ProcessManager } from '../windowing/ProcessManager';
import { HostTransport } from '../../ipc/HostTransport';
import { HostApiRouter } from '../../api/HostApiRouter';
import { DeviceStreams } from '../../api/DeviceStreams';

// Shell Core & Services
import { UriRouter } from './UriRouter';
import { NavHistory } from './NavHistory';
import { DesktopEnvironment } from './DesktopEnvironment';
import { EventOrchestrator } from './EventOrchestrator';
import { CognitiveManager } from '../services/CognitiveManager';
import { SessionManager } from '../services/SessionManager';
import { ThemeService } from '../services/ThemeService';
import { wireOsAnnouncements } from './OsAnnouncer';
import { MaintenanceDaemon } from '../services/MaintenanceDaemon';
import { DialogService } from '../services/DialogService';
import { VfsEventRecorder } from '../services/VfsEventRecorder';
import { ProcessEventRecorder } from '../services/ProcessEventRecorder';
import { HostGuestToolInvoker } from '../services/HostGuestToolInvoker';
import { ProviderManager } from '../../core/vfs/ProviderManager';
import { HistoryEventRecorder } from '../services/HistoryEventRecorder';
import { SyncAdapterHost } from '../services/SyncAdapterHost';
import { promptCloudSignInAtBoot } from '../services/CloudSignInPrompt';
import { StorageLossGuard } from '../../core/sys/StorageLossGuard';
import { instanceGuard } from '../../core/sys/InstanceGuard';
import { LocalReset } from '../../core/sys/LocalReset';
import { HostReload } from '../../core/sys/HostReload';
import { OS_VERSION } from '../../config/version';
import { VfsFsck } from '../../core/vfs/VfsFsck';
import { LocaleService } from '../services/LocaleService';
import { t } from '../../i18n/i18n';
import { i18n } from '../../i18n/i18n';
import { wireNodeLimits } from './nodeLimitsWiring';

export class SystemBootstrapper {
  public static async boot(): Promise<void> {
    console.log('[Itera] Booting OS v2...');

    // ==========================================
    // 0. Storage Persistence & UI Initialization
    // ==========================================
    try {
      if (navigator.storage && navigator.storage.persist) {
        const isPersisted = await navigator.storage.persist();
        console.log(`[SystemBootstrapper] Storage persistence: ${isPersisted ? 'Granted' : 'Denied'}`);
      }
    } catch (e) {
      console.warn('[SystemBootstrapper] Failed to request storage persistence:', e);
    }

    const dialogService = new DialogService();
    window.AppUI = dialogService;

    // 覆いの文は部品（core/sys。ミャク楽と同じ中身）の外から差し込む。言語が切り替われば差し替える（T-0545）
    const applyGuardTexts = () => {
      instanceGuard.overlayText = { title: t('guard.movedTab.title'), body: t('guard.movedTab.body') };
      StorageLossGuard.overlayText = { title: t('guard.storageLost.title'), body: t('guard.storageLost.body') };
    };
    applyGuardTexts();
    i18n.onChange(applyGuardTexts);

    // 起動失敗画面で「工場出荷状態に戻す」が押されていれば、DB 接続もデーモンも無いこの時点で消す（T-0381）。
    await LocalReset.enforceAtBoot();

    // ==========================================
    // 1. VFS Subsystem Initialization
    // ==========================================
    const nodeStore = new NodeStore();
    const contentStore = new ContentStore();
    const pathResolver = new PathResolver(nodeStore);
    const eventBus = new VfsEventBus();
    const vfs = new VfsService(nodeStore, contentStore, pathResolver, eventBus);

    await nodeStore.loadAll();

    // 起動失敗画面で「修復して起動」が押されていれば、配信の書き直しより前にメタデータと実体の食い違いを直す（T-0381）。
    if (LocalReset.consumeRepairRequest()) {
      try {
        const report = await new VfsFsck(nodeStore, contentStore).runRepair();
        console.warn('[SystemBootstrapper] Repair before boot:', report);
        LocalReset.setNotice(
          report.totalErrorsFixed > 0 ? { kind: 'repaired', fixed: report.totalErrorsFixed } : { kind: 'repair_clean' },
        );
      } catch (e) {
        console.error('[SystemBootstrapper] Repair before boot failed:', e);
        LocalReset.setNotice({
          kind: 'repair_failed',
          reason: (e as { message?: string } | null)?.message || String(e),
        });
      }
    }

    const initializer = new VfsInitializer(vfs, nodeStore, pathResolver);
    await initializer.initialize();

    // ゲスト空間の場所（system/config/paths.json。T-0614）。層の並びはここで固定する。
    // ホストはこれ以外に memory/ data/ user/ … のような名前を知らない。
    const guestPaths = initializer.guestPaths;
    const configLayers = configLayersOf(guestPaths);
    const registryLayers = registryLayersOf(guestPaths);
    const localeLayers = localeLayersOf(guestPaths);

    // ==========================================
    // 2. System State & Registry Initialization
    // ==========================================
    const configManager = new ConfigManager(vfs, eventBus, configLayers);
    await configManager.loadAll();
    // ノードの数の上限（T-0830）。設定の値をそのまま渡す（倒すのは VFS。壊れていても投げない）
    wireNodeLimits(vfs, configManager);

    const appRegistry = new AppRegistry(vfs, eventBus, registryLayers);
    await appRegistry.loadAll();

    // 配信物の特権の表（system の主体で動いてよいファイル。T-0904）
    const privileges = new PrivilegeTable(vfs, eventBus);
    await privileges.load();

    const resolver = new FileAssociationResolver(vfs, appRegistry, eventBus, registryLayers);
    await resolver.loadAssociations();

    // OS のチャットの会話（メモリ）と、その保存（IndexedDB）。保存を読み戻してから、以後の変更を書く（T-0903）
    const history = new HistoryManager();
    const historyStore = new HistoryStore();
    await historyStore.attach(history);

    const logger = new SystemLogger(vfs);

    // ==========================================
    // 3. Control Layer Initialization
    // ==========================================
    const toolExecutionRecorder = new ToolExecutionRecorder(logger);
    const toolRegistry = new ToolRegistry(appRegistry, toolExecutionRecorder);
    registerBasicTools(toolRegistry);
    registerFSTools(toolRegistry);
    registerSearchTools(toolRegistry);
    registerSysTools(toolRegistry);
    registerUITools(toolRegistry);

    const translator = new Translator();
    // ゲストへの道（IPC）。ゲスト宛ての要求と知らせは、これを持つ ProcessManager だけが出す（T-0912）
    const transport = new HostTransport();
    const processManager = new ProcessManager(vfs, appRegistry, configManager, transport);

    // 動作中にブラウザのデータが消されたら、全プロセス（デーモンを含む）を止めてから読み込み直す。
    // 古い在庫のまま走らせない（T-0383。Itera にはクラウドが無いので消えたものは戻らない）。
    const haltAllProcesses = () => {
      for (const pid of Array.from(processManager.processes.keys())) {
        try {
          processManager.kill(OS_MOVER, pid);
        } catch {
          /* 止められないものは放置して読み込み直す */
        }
      }
    };
    StorageLossGuard.onTrip(haltAllProcesses);

    // 別のタブが「Use this tab」を押したら、全プロセスを止めて鍵を渡し、読み込み直して待機中のタブになる（T-0384）。
    instanceGuard.onHandover(haltAllProcesses);
    nodeStore.setStorageLossHandler((reason) => void StorageLossGuard.trip(`vfs ${reason}`));
    historyStore.setStorageLossHandler((reason) => void StorageLossGuard.trip(`history ${reason}`));
    const uriRouter = new UriRouter('open');

    // アプリをまたぐ「戻る／進む」（T-0453）。OS（ProcessManager）が持つ「現在の場所」の変化を購読して積む。
    // 戻る・進むは記録した URI を、頼んだ者（mover）として uriRouter.dispatch に渡すだけ。ブラウザ連動は preferences.navBrowserSync（既定 true）で切れる
    const navBrowserSync = configManager.get('preferences')?.navBrowserSync !== false;
    const navHistory = new NavHistory({
      navigate: (uri, mover) => {
        uriRouter.dispatch(uri, mover);
      },
      browser: navBrowserSync && typeof window !== 'undefined' && window.history ? window.history : null,
    });
    processManager.on('current_route_changed', (route: { pid: string; uri: string }) => navHistory.record(route));
    if (navBrowserSync && typeof window !== 'undefined') {
      window.addEventListener('popstate', (e) => {
        void navHistory.onPopState(e.state);
      });
    }

    // 同期アダプタのホスト。実際の読み込みは DesktopEnvironment（=描画スロットの供給元）
    // の構築後に行う必要があるため、ここでは生成のみ。
    const syncAdapterHost = new SyncAdapterHost(vfs, configManager, processManager);

    // ==========================================
    // 4. Shell Services & UI Layer
    // ==========================================
    // ルートの束（OS のチャットのエンジン。T-0903・EngineBundle.ts）。上流とプロンプトは CognitiveManager が後で差す。
    // ルートは AI の役割で書く。会話に結び付いたもの（空にする・添付を置く・いまの会話）を知っているのは
    // SessionManager なので、ここは配線するだけ
    const agentFs = (engineId: string) => vfs.as({ principal: AGENT_PRINCIPAL, origin: engineId });
    const root = createEngineBundle({
      id: ROOT_ENGINE_ID,
      role: 'root',
      history,
      vfs,
      configManager,
      translator,
      registry: toolRegistry,
      fs: agentFs(ROOT_ENGINE_ID),
      conversation: {
        reset: (options) => sessionManager.clearSession(options),
        putAttachment: (name, blob) => sessionManager.putAttachment(name, blob),
        current: () => sessionManager.currentSession(),
        currentId: () => sessionManager.currentId(),
      },
      contextLimit: () => cognitiveManager.contextLimit(),
    });

    const cognitiveManager = new CognitiveManager(configManager, root.engine, logger, vfs, registryLayers);
    const sessionManager = new SessionManager(vfs, history, historyStore, logger, root.tools, {
      keep: () => configManager.get('preferences')?.sessionHistoryKeep,
      // VFS の保存先は paths.json の user.sessions（T-0614）。ここから自動で決まり、利用者に場所を訊かない
      sessionsDir: () => configManager.paths().user.sessions,
    });
    // 切り替えを断る判定（走っている束を見捨てない）。知っているのは Engine なので、ここで配線するだけ
    sessionManager.setBusyProbe(() => root.engine.isBusy());
    // いまの会話の id を確定する（添付の置き場 `system/temp/sessions/<id>/` を同期で答えるため）
    await sessionManager.init();
    const themeService = new ThemeService(configManager, vfs);
    // UI の言語（appearance.locale）。英語はホストにあり、VFS の言語ファイルを上に重ねる（P-0046 / T-0545）
    const localeService = new LocaleService(configManager, vfs, eventBus, { layers: localeLayers });
    const maintenanceDaemon = new MaintenanceDaemon(processManager, logger, appRegistry);

    const desktop = new DesktopEnvironment(
      vfs,
      nodeStore,
      contentStore,
      eventBus,
      appRegistry,
      resolver,
      processManager,
      uriRouter,
      cognitiveManager,
      configManager,
      syncAdapterHost,
      sessionManager,
    );

    // ==========================================
    // 5. IPC Routing & Event Orchestration
    // ==========================================
    toolRegistry.setGuestToolInvoker(new HostGuestToolInvoker(processManager));

    // プロバイダマネージャーの初期化と VFS への注入
    const providerManager = new ProviderManager(eventBus, processManager, pathResolver);
    vfs.setProviderManager(providerManager);

    // セキュリティ: PID偽装防止のための発信元検証
    transport.setSourceValidator((pid: string, sourceWindow: Window) => {
      const proc = processManager.processes.get(pid);
      if (!proc || !proc.iframe) return false;
      return proc.iframe.contentWindow === sourceWindow;
    });

    // HostApiRouter が要求するインターフェースをエミュレートする Facade（道具に見せる shell は下の toolShellFor）
    const shellFacade = {
      panels: desktop.panels,
      modals: desktop.modals,
      _closeMobileDrawers: () => desktop.closeMobileDrawers(),
      _revealInExplorer: (path: string) => desktop.revealInExplorer(path),
      // 関連付けで開く（ゲストの MetaOS.host.open。T-0344）。誰が開くか（mover）は、呼んだプロセスから HostApiRouter が決める。intent の登録は EventOrchestrator にあり、
      // dispatch は同期で登録済みの handler を呼ぶだけなので、ここで router を握っていれば足りる
      _openPath: (path: string, mover: Mover) => uriRouter.dispatch(`metaos://open/${path}`, mover),
      getMergedProviders: () => cognitiveManager.getMergedProviders(),
      getContextLimit: () => cognitiveManager.contextLimit(),
      resolveLlm: (config: any) => cognitiveManager.resolveLlm(config),
      listLlmModels: () => cognitiveManager.listModels(),
      navHistory: navHistory,
    };

    desktop.bindNavHistory(navHistory);

    // 道具に見せる画面とプロセス（道具の文脈の shell。ToolContext.ts）。エンジンのものではないので、束の外から差す。
    // プロセスの口は、エンジンごとの取っ手（engineProcesses.ts。動かせるのは自分に仕えるプロセスだけ・ルートは全部）
    const toolShellFor = (engineId: string): ToolShell => ({
      // 利用者の取っ手（files・open が、利用者に見せるために読む。T-0903）
      userFs: vfs.as(USER_ACTOR),
      processes: createEngineProcesses({ processManager }, engineId),
      resolver,
      modals: desktop.modals,
      _revealInExplorer: (path: string) => desktop.revealInExplorer(path),
    });
    root.engine.extraContext.shell = toolShellFor(ROOT_ENGINE_ID);

    // 束の表（EngineManager.ts。T-0908）: ルートと、ゲストのプロセスが頼んで作らせる束（頼む口は HostApiRouter の engine:*）。
    // エンジンは揮発なので、前の起動が残した添付の置き場はここで掃く
    const engineManager = new EngineManager({
      root,
      vfs,
      configManager,
      translator,
      registry: toolRegistry,
      fsFor: agentFs,
      shellFor: toolShellFor,
      processes: processManager,
      cognitive: cognitiveManager,
      logger,
    });
    void engineManager.sweepLeftovers();
    // エンジンの一覧の窓（metaos://system/engines）が、束の表を読む（読むだけ。T-0916）
    desktop.bindEngines(engineManager);

    // カメラ・マイクの流れをゲストへ渡す口（MetaOS.device.openStream。T-0971）と、使用中の表示。
    // 機器を取るのはホストの文書（ゲストは opaque origin で、ブラウザが getUserMedia を断る）。STUN・TURN は使わない
    const frameGrabber = new FrameGrabber();
    const streamLabelOf = (pid: string): string => {
      const proc = processManager.processes.get(pid);
      if (!proc) return pid;
      const entry =
        proc.type === 'daemon'
          ? appRegistry.getService(proc.app)
          : appRegistry.getAllApps().find((a) => a.path === proc.path.split(/[?#]/)[0]);
      return entry?.name ? `${entry.name} (${pid})` : pid;
    };
    let streamIndicator: DeviceStreamIndicator | null = null;
    const deviceStreams = new DeviceStreams({
      media: () => navigator.mediaDevices ?? null,
      createPeer: () => new RTCPeerConnection({ iceServers: [] }),
      send: (pid, action, payload) => processManager.notify(pid, action, payload),
      grab: (stream, options) => frameGrabber.grab(stream as unknown as MediaStream, options),
      release: (stream) => frameGrabber.release(stream as unknown as MediaStream),
      onChange: () => streamIndicator?.refresh(),
    });
    streamIndicator = new DeviceStreamIndicator(deviceStreams, streamLabelOf);

    // ゲストが頼むページの読み直し（MetaOS.host.reload。T-1440）
    const hostReload = new HostReload({
      allowed: () => configManager.get('preferences')?.allowGuestReload,
      store: () => window.sessionStorage,
      now: () => Date.now(),
      reload: () => window.location.reload(),
      // 会話の保存は 0.5 秒遅れて走る。待たずに読み直すと、最後のターンが残らない
      flush: () => historyStore.persist(),
      notify: (message) => dialogService.notify(message),
      version: OS_VERSION,
      root,
    });

    new HostApiRouter(transport, {
      vfs,
      configManager,
      appRegistry,
      privileges,
      associations: resolver,
      processManager,
      navHistory,
      // そのプロセスが仕えるエンジンの束（プロセスの記録の engine から引く）
      engineFor: (pid) => engineManager.bundleFor(pid),
      // 呼んだプロセスが持っているエンジン（MetaOS.engine）
      engines: engineManager,
      deviceStreams,
      sessionManager,
      vendorCatalog: new VendorCatalog(vendorHrefOf(import.meta.env.BASE_URL, document.baseURI)),
      shell: shellFacade as any,
      hostReload,
    });

    const orchestrator = new EventOrchestrator(
      desktop,
      vfs,
      root,
      processManager,
      uriRouter,
      sessionManager,
      cognitiveManager,
      resolver,
      eventBus,
      configManager,
    );

    // VfsEventRecorder の初期化と起動
    const vfsEventRecorder = new VfsEventRecorder(eventBus, logger);
    vfsEventRecorder.start();

    // ProcessEventRecorder の初期化と起動
    const processEventRecorder = new ProcessEventRecorder(processManager, logger);
    processEventRecorder.start();

    // HistoryEventRecorder の初期化と起動
    const historyEventRecorder = new HistoryEventRecorder(history, logger);
    historyEventRecorder.start();

    // ==========================================
    // 6. Final Bindings & Boot Execution
    // ==========================================

    // システムリセットなどの特殊なクリーンアップバインディング
    desktop.modals.system.on('reset', async () => {
      try {
        // メタデータ（IndexedDB）を消す前に、ファイル実体（OPFS）を全削除してリソースリークを防ぐ
        await contentStore.clearAll();
        await nodeStore.clearAll();
        window.location.reload();
      } catch (e) {
        console.error('System reset failed:', e);
      }
    });

    processManager.on('process_killed', (pid: string) => {
      toolRegistry.removeToolsByPid(pid);
    });

    cognitiveManager.setStatusCallback((modelString) => {
      const statusEl = document.getElementById('model-status');
      if (!statusEl) return;
      statusEl.textContent = modelString;
    });

    themeService.setOnThemeAppliedCallback((payload) => {
      desktop.modals.editor.setTheme(payload.isDark ? 'dark' : 'light');
      desktop.modals.editor.updateTypography(payload.fontSize, payload.monoFont);
    });

    // ルーティングとイベントの活性化
    orchestrator.bindAll();
    themeService.start();
    localeService.start();
    // OS の状態の告知（config_changed / theme_changed / registry_changed / chat_changed）。反応するかはアプリが決める（T-0539）
    // nav_changed もここから出る（活性の変化。ホストの ← → は DesktopEnvironment が別に購読する）
    wireOsAnnouncements({
      configManager,
      themeService,
      navHistory,
      appRegistry,
      associations: resolver,
      history,
      broadcast: (name, payload) => processManager.broadcast(name, payload),
    });
    cognitiveManager.start(); // llm.json の変更でアダプタを作り直す（入口では作り直さない。T-0313）

    // 初期化タスクの実行
    // 言語は起動の最初から控え（localStorage）で当たっている。ここで VFS の言語ファイルから読み直して確定する
    await localeService.load();
    await themeService.applyAppearance(configManager.get('appearance') || { theme: 'system/themes/dark.json' });
    // チャットに描かないイベントの種類（preferences.hiddenEventTypes。既定 []、ミャク楽は tool_available/info を隠して配る）
    //
    // 判定は持ち主に置く（T-0304）:
    //   「設定が変わったか」   … ConfigManager（旧値と新値を同時に持つ唯一の場所）
    //   「その変化が絵に効くか」… ChatPanel（自分が何に依存して描いているかを知る唯一の場所）
    // 配線であるここは何も計算しない。返事に従って描き直すだけである。
    // かつてここが無条件に描き直していたため、設定ファイルが書かれるたびに
    // 履歴が丸ごと組み直され、チャット欄が最下部へ飛んでいた。
    desktop.panels.chat.setHiddenEventTypes(configManager.get('preferences')?.hiddenEventTypes);
    // 一覧の並びの上書き（appearance.sortWeight）。同じ形で、判定は持ち主（Explorer）に置く。
    desktop.panels.explorer.setSortWeights(configManager.get('appearance')?.sortWeight);
    // AI の領域の記号（✨）は名前が配布物ごとに違うので、paths.json から引いて足す（T-0614）
    desktop.panels.explorer.setRootIcons(
      rootIconsFor(configManager.paths().agent.home, configManager.get('appearance')?.rootIcons),
    );
    // 木を描くのは、並びと記号を渡したこの後の 1 回だけ（T-1387）。
    // 以前は Explorer が構築のときに既定の並び・記号で描き、ここで記号（✨）が足されてもう一度全部描いていた
    desktop.panels.explorer.start();
    configManager.onUpdate((config) => {
      if (desktop.panels.chat.setHiddenEventTypes(config.preferences?.hiddenEventTypes)) {
        desktop.panels.chat.renderHistory(history.get());
      }
      desktop.panels.explorer.setSortWeights(config.appearance?.sortWeight);
      desktop.panels.explorer.setRootIcons(
        rootIconsFor(configManager.paths().agent.home, config.appearance?.rootIcons),
      );
    });
    desktop.panels.chat.renderHistory(history.get());
    // 言語を切り替えたら会話欄の枠の文（ボタン・読み込み中の表示など）を描き直す。本文は訳さない（T-0545）
    i18n.onChange(() => desktop.panels.chat.renderHistory(history.get()));
    desktop.updateStorageUI(vfs.getUsage());
    // ここまでに越えていた数の線は知らせない（既に越えた環境は、帯の色と文字だけ。T-0830）
    desktop.armStorageNotices();

    await cognitiveManager.refreshEngineConfig();
    await maintenanceDaemon.start();
    // 前のページが読み直しの控えを残していれば、会話に知らせる（T-1440）
    hostReload.onBooted();

    // 同期アダプタの読み込み。
    // DesktopEnvironment の構築後でなければ描画スロットを受け取れないため、
    // ここまで遅延させている。個々のアダプタの失敗は内部で握り潰され、
    // 起動シーケンス全体を止めない。
    await syncAdapterHost.loadAll();

    // ダッシュボードの起動
    const homePath = configManager.homePath();
    await processManager.spawn(OS_MOVER, { path: homePath, show: true });

    // 未ログインで起きたらクラウドの画面を最初から出しておく（preferences.promptCloudSignIn。T-0778）。
    // アダプタの復元（connecting）が終わるのを待ってから判定するので await しない —— ホームを止めない
    void promptCloudSignInAtBoot(syncAdapterHost, {
      readPref: () => configManager.get('preferences')?.promptCloudSignIn,
      open: () => desktop.modals.sync.open(),
      onPrompt: (states) => logger.log('system', { action: 'cloud_sign_in_prompt', adapters: states }),
    });

    // 配布物の形を決めるファイルが無い／壊れている（T-0614）。起動は止めないが、黙って他所の形を仮定もしない
    if (initializer.distributionProblems.length > 0) {
      logger.log('system', { action: 'distribution_problems', problems: initializer.distributionProblems });
    }
    if (initializer.guestPathsSource === 'none') {
      logger.log('system', {
        action: 'guest_paths_missing',
        message: 'system/config/paths.json is neither in the VFS nor in the distribution.',
      });
      dialogService.notify(t('notice.pathsMissing'), 'warning');
    }

    // 前回、動作中にブラウザのデータが消されて読み込み直したなら、1 度だけ伝える（黙って戻すと障害に見える）
    const storageLoss = StorageLossGuard.consumeNotice();
    if (storageLoss) {
      logger.log('system', {
        action: 'storage_loss',
        message: `Reloaded after local storage was removed underneath a running session (${storageLoss}).`,
      });
      dialogService.notify(t('notice.storageLost'), 'warning');
    }

    // 起動失敗画面からの消去・修復の結果を 1 度だけ伝える（黙って消すと障害に見える）
    const resetNotice = LocalReset.consumeNotice();
    if (resetNotice) {
      const reason = String((resetNotice as any).reason ?? '');
      const fixed = Number((resetNotice as any).fixed ?? 0);
      // ログは英語に固定する（AI も読む）。通知だけを今の言語で出す（T-0545）
      const text = {
        reset_done: ['Local data has been reset to factory state.', t('notice.resetDone'), 'warning'],
        reset_failed: [
          `Could not erase local data. Close other tabs and try again: ${reason}`,
          t('notice.resetFailed', { reason }),
          'error',
        ],
        repair_clean: ['Repair ran, but no problems were found in the file system.', t('notice.repairClean'), 'info'],
        repaired: [
          `Repaired the file system (${fixed} issues). Rescued files are in .lost+found.`,
          t('notice.repaired', { count: fixed }),
          'warning',
        ],
        repair_failed: [`Repair failed: ${reason}`, t('notice.repairFailed', { reason }), 'error'],
      }[resetNotice.kind] as [string, string, string];
      logger.log('system', { action: 'local_reset', message: `${resetNotice.kind}: ${text[0]}` });
      dialogService.notify(text[1], text[2]);
    }

    logger.log('system', {
      action: 'boot',
      message: 'System booted successfully',
    });
    console.log('[Itera] OS Ready.');
  }
}

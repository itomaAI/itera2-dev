/**
 * src/shell/core/DesktopEnvironment.ts
 * Itera OS v2: UI & Presentation Layer Manager
 */

import type { VfsService } from '../../core/vfs/VfsService';
import type { NodeStore } from '../../core/vfs/NodeStore';
import type { ContentStore } from '../../core/vfs/ContentStore';
import type { VfsEventBus } from '../../core/vfs/VfsEventBus';
import type { AppRegistry } from '../../core/sys/AppRegistry';
import type { FileAssociationResolver } from '../../core/sys/FileAssociationResolver';
import type { ProcessManager } from '../windowing/ProcessManager';
import type { UriRouter } from './UriRouter';
import type { CognitiveManager } from '../services/CognitiveManager';
import type { ConfigManager } from '../../core/sys/ConfigManager';

// Panels
import { SYSTEM_PRINCIPAL, USER_PRINCIPAL, type Principal } from '../../core/vfs/types';

// Panels
import { Explorer } from '../panels/Explorer';
import { ChatPanel } from '../panels/ChatPanel';
// Modals
import { EditorModal } from '../modals/EditorModal';
import { MediaViewer } from '../modals/MediaViewer';
import { SystemModal } from '../modals/SystemModal';
import { ApiSettingsModal } from '../modals/ApiSettingsModal';
import { TaskSwitcherModal } from '../modals/TaskSwitcherModal';
import { CameraModal } from '../modals/CameraModal';
import { AudioModal } from '../modals/AudioModal';
import { ProcessMonitorModal } from '../modals/ProcessMonitorModal';
import { EngineMonitorModal, type EngineOverviewSource } from '../modals/EngineMonitorModal';
import { PropertiesModal } from '../modals/PropertiesModal';
import { CommandPaletteModal } from '../modals/CommandPaletteModal';
import { FilePickerModal } from '../modals/FilePickerModal';
import { SyncModal } from '../modals/SyncModal';
import { SessionHistoryModal } from '../modals/SessionHistoryModal';
import type { SessionManager } from '../services/SessionManager';
import { normalizeKeep } from '../../core/state/sessionArchive';
import { NodeLineNotifier, crossingMessage, readNodes, renderStorage, storageView } from './storageIndicator';
import type { SyncAdapterHost, SyncAdapterStatus } from '../services/SyncAdapterHost';
// Services
import { LpmlRenderer } from '../services/LpmlRenderer';
import { PanelLayout } from './PanelLayout';
import { t } from '../../i18n/i18n';
import { bindText } from '../../i18n/staticTexts';
import { GUEST_SAME_ORIGIN_SWITCH } from '../../config/guest_origin_policy';
import { unregisterHostServiceWorkers } from '../windowing/hostServiceWorkers';
import { USER_MOVER, type Mover } from '../windowing/processGate';

export class DesktopEnvironment {
  // Components
  public readonly explorer: Explorer;
  public readonly chatPanel: ChatPanel;
  public readonly commandPalette: CommandPaletteModal;
  public readonly panelLayout: PanelLayout;

  private _editorModal: EditorModal;
  private _mediaViewer: MediaViewer;
  private _cameraModal: CameraModal;
  private _audioModal: AudioModal;
  private _systemModal: SystemModal;
  private _apiSettingsModal: ApiSettingsModal;
  private _taskSwitcherModal: TaskSwitcherModal;
  private _processMonitorModal: ProcessMonitorModal;
  private _engineMonitorModal: EngineMonitorModal;
  private _propertiesModal: PropertiesModal;
  private _filePickerModal: FilePickerModal;
  private _syncModal: SyncModal;
  private _sessionHistoryModal: SessionHistoryModal;

  private saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  /** ノードの数の線を越えた知らせを 1 回ずつにする（T-0830） */
  private nodeLineNotifier = new NodeLineNotifier();
  private activePrincipal: Principal = USER_PRINCIPAL;
  public isSudoMode: boolean = false;

  constructor(
    vfs: VfsService,
    nodeStore: NodeStore,
    contentStore: ContentStore,
    eventBus: VfsEventBus,
    appRegistry: AppRegistry,
    resolver: FileAssociationResolver,
    processManager: ProcessManager,
    uriRouter: UriRouter,
    cognitiveManager: CognitiveManager,
    configManager: ConfigManager,
    adapterHost: SyncAdapterHost,
    sessionManager: SessionManager,
  ) {
    const lpmlRenderer = new LpmlRenderer();

    // Panels
    this.chatPanel = new ChatPanel(lpmlRenderer);
    this.chatPanel.setVfs(vfs);
    this.chatPanel.setPrincipalProvider(() => this.getActivePrincipal());
    this.explorer = new Explorer(vfs, eventBus, resolver, () => this.getActivePrincipal());

    // Modals
    this._editorModal = new EditorModal();
    this._mediaViewer = new MediaViewer();
    this._cameraModal = new CameraModal();
    this._audioModal = new AudioModal();
    this._systemModal = new SystemModal(vfs, nodeStore, contentStore);

    // ApiSettingsModal は duck typing で CognitiveManager を渡す (getMergedProviders を持つため)
    this._apiSettingsModal = new ApiSettingsModal(cognitiveManager);
    this._taskSwitcherModal = new TaskSwitcherModal(processManager, appRegistry, configManager);
    this._processMonitorModal = new ProcessMonitorModal(processManager, appRegistry, configManager);
    // 動いているエンジンの一覧（T-0916）。束の表は画面より後に出来るので、bindEngines で差す
    this._engineMonitorModal = new EngineMonitorModal();
    this._processMonitorModal.linkTo(() => this._engineMonitorModal.open());
    this._engineMonitorModal.linkTo(() => this._processMonitorModal.open());
    this._propertiesModal = new PropertiesModal(vfs);
    this._filePickerModal = new FilePickerModal(vfs, () => this.getActivePrincipal());
    this.commandPalette = new CommandPaletteModal(vfs, appRegistry, uriRouter, () => this.getActivePrincipal());
    // 「起動時にこの画面を開く」は preferences.promptCloudSignIn（T-0778）。モーダルは設定の持ち主を知らない
    this._syncModal = new SyncModal(adapterHost, {
      get: () => configManager.get('preferences')?.promptCloudSignIn === true,
      set: (value) => configManager.update('preferences', { promptCloudSignIn: value }),
    });
    // 会話のセッション一覧（T-0613）。一覧は IndexedDB の索引だけで描き、VFS は保存／読み込みで選んだ 1 ファイルにしか触らない
    this._sessionHistoryModal = new SessionHistoryModal(sessionManager, this._filePickerModal, {
      getActivePrincipal: () => this.getActivePrincipal(),
      keep: () => normalizeKeep(configManager.get('preferences')?.sessionHistoryKeep),
    });

    this.panelLayout = new PanelLayout();
    this.panelLayout.init();
    // 登録簿で immersive のアプリが前面に出たら集中モードへ、別のアプリに替わったら（自動で入っていたなら）戻す（T-0641）
    processManager.on('foreground_changed', (proc: { path: string }) => {
      const app = appRegistry.getAllApps().find((a) => a.path === proc.path);
      this.panelLayout.onForegroundApp(app?.immersive === true);
    });
    this._bindMobileNavigation();
    this._bindCommandPaletteShortcut();
    this._bindSudoToggle();
    this._bindGuestOriginToggle(processManager);
    this._bindCloudSync(adapterHost);
  }

  /**
   * ストレージパネルの雲アイコンに同期モーダルを結びつける。
   *
   * ホストが持つのは「ボタンを押したらモーダルを開く」ことと
   * 「集約された状態でアイコンの色を変える」ことだけであり、
   * どのプロバイダが存在するかは一切知らない。
   */
  private _bindCloudSync(adapterHost: SyncAdapterHost): void {
    const btn = document.getElementById('btn-cloud-sync');
    if (btn) {
      btn.addEventListener('click', () => this._syncModal.toggle());
    }

    adapterHost.onStatusChange((summary: SyncAdapterStatus) => {
      if (!btn) return;
      // ヘッダー群（🔒 / ⚙）と同じ寸法に揃えること。
      // ここを index.html 側のクラスと食い違わせると、最初の状態通知で
      // ボタンの見た目が別サイズに飛ぶ。
      const base = 'p-1.5 rounded transition hover:bg-hover';
      const accentByState: Record<string, string> = {
        connected: summary.accentClass || 'text-primary',
        connecting: 'text-warning',
        error: 'text-error',
        disconnected: 'text-text-muted hover:text-text-main',
      };
      btn.className = `${base} ${accentByState[summary.state] || accentByState.disconnected}`;
      // 属性に印を付けておけば、言語を切り替えたときにも当て直される（staticTexts）
      if (summary.detail) bindText(btn, 'shell.cloudSyncWithDetail', { detail: summary.detail }, 'title');
      else bindText(btn, 'shell.cloudSync', undefined, 'title');
    });
  }

  public getActivePrincipal(): Principal {
    return this.activePrincipal;
  }

  // --- Getters for HostApiRouter and Orchestrator ---

  public get panels() {
    return {
      chat: this.chatPanel,
      explorer: this.explorer,
    };
  }

  public get modals() {
    return {
      editor: this._editorModal,
      media: this._mediaViewer,
      camera: this._cameraModal,
      audio: this._audioModal,
      system: this._systemModal,
      apiSettings: this._apiSettingsModal,
      taskSwitcher: this._taskSwitcherModal,
      processMonitor: this._processMonitorModal,
      engineMonitor: this._engineMonitorModal,
      properties: this._propertiesModal,
      filePicker: this._filePickerModal,
      sync: this._syncModal,
      sessions: this._sessionHistoryModal,
    };
  }

  // --- UI Manipulation Methods ---

  /**
   * 容量の帯を描き直す（VFS が変わるたび・起動のとき）。段はバイトと数の悪いほう、数は警告以上で文字にも出す。
   * 数が線を下から越えたときだけ 1 回知らせる（起動が済む前に越えていた線は知らせない。T-0830）。
   * 投げない（usage が壊れていても、帯を描けないだけ）。決め方は storageIndicator.ts
   */
  public updateStorageUI(usage: { used: number; max: number; percent: number; nodes?: unknown }): void {
    try {
      const bar = document.getElementById('storage-usage-bar');
      const text = document.getElementById('storage-usage-text');
      if (bar && text) renderStorage(bar, text, storageView(usage));
      const crossing = this.nodeLineNotifier.observe(readNodes(usage));
      if (crossing && window.AppUI)
        window.AppUI.notify(crossingMessage(crossing), crossing.line === 'max' ? 'error' : 'warning');
    } catch (e) {
      console.warn('[DesktopEnvironment] storage indicator', e);
    }
  }

  /** 起動が済んだ。これより後に数が線を越えたら知らせる（それまでに越えていた線は知らせない。T-0830） */
  public armStorageNotices(): void {
    this.nodeLineNotifier.arm();
  }

  public triggerAutoSaveFeedback(): void {
    const bar = document.getElementById('storage-usage-bar');
    const statusEl = document.getElementById('save-status');

    if (this.saveFeedbackTimer) clearTimeout(this.saveFeedbackTimer);

    if (bar) {
      bar.classList.add('brightness-150', 'shadow-[0_0_8px_rgba(255,255,255,0.6)]');
    }

    if (statusEl) {
      statusEl.classList.remove('opacity-0');
      // 状態の飾りは英語に固定する（T-0546。訳の対象外）
      statusEl.textContent = 'Saved';
      statusEl.className = 'text-[0.625rem] text-success italic transition-opacity';
    }

    this.saveFeedbackTimer = setTimeout(() => {
      if (bar) {
        bar.classList.remove('brightness-150', 'shadow-[0_0_8px_rgba(255,255,255,0.6)]');
      }
      if (statusEl) {
        statusEl.classList.add('opacity-0');
      }
    }, 300);
  }

  /** 束の表を、エンジンの一覧の窓に差す（束の表は画面より後に出来る。T-0916） */
  public bindEngines(source: EngineOverviewSource): void {
    this._engineMonitorModal.bind(source);
  }

  /** アドレスバー左の ← →（T-0453）。活性は履歴の変化で描き直す。ホストの UI はここだけ */
  public bindNavHistory(nav: {
    back(mover: Mover): Promise<boolean>;
    forward(mover: Mover): Promise<boolean>;
    state(): { canBack: boolean; canForward: boolean };
    onChange(cb: (s: { canBack: boolean; canForward: boolean }) => void): void;
  }): void {
    const back = document.getElementById('btn-nav-back') as HTMLButtonElement | null;
    const fwd = document.getElementById('btn-nav-forward') as HTMLButtonElement | null;
    const paint = (s: { canBack: boolean; canForward: boolean }) => {
      if (back) back.disabled = !s.canBack;
      if (fwd) fwd.disabled = !s.canForward;
    };
    // 画面のボタンは、利用者の操作
    if (back) back.addEventListener('click', () => void nav.back(USER_MOVER));
    if (fwd) fwd.addEventListener('click', () => void nav.forward(USER_MOVER));
    nav.onChange(paint);
    paint(nav.state());
  }

  public updateAddressBar(uri: string): void {
    const addressBar = document.getElementById('preview-address-bar') as HTMLInputElement;
    if (addressBar) {
      addressBar.value = uri;
    }
  }

  /**
   * モバイル配置のときだけファイルの引き出しを開く。
   * 「モバイルか」は状態で持たず、ナビの釦が画面に在るか（md:hidden）から導く。
   */
  public openMobileFilesDrawer(): void {
    const btnFiles = document.getElementById('mobile-nav-files');
    if (btnFiles && btnFiles.offsetParent !== null) btnFiles.click();
  }

  /**
   * エクスプローラで path を見せる（ディレクトリを「開く」の受け皿。T-0344 で 1 か所にまとめた）。
   * 木に無ければ false。在れば、PC で畳んであるパネルを開き、スマホなら引き出しを出す。
   * 「見せる」と言いながらパネルが閉じたままにならないように、開くのはここが引き受ける。
   */
  public revealInExplorer(path: string): boolean {
    const ok = this.explorer.reveal(path);
    if (!ok) return false;
    this.panelLayout.setExplorer(true);
    this.openMobileFilesDrawer();
    return true;
  }

  public closeMobileDrawers(): void {
    const btnView = document.getElementById('mobile-nav-view');
    if (btnView) {
      btnView.click();
    }
  }

  // --- Internal Binding ---

  private _bindMobileNavigation(): void {
    const btnFiles = document.getElementById('mobile-nav-files');
    const btnChat = document.getElementById('mobile-nav-chat');
    const btnView = document.getElementById('mobile-nav-view');
    const overlay = document.getElementById('mobile-overlay');
    const sidebar = document.getElementById('sidebar');
    const chatPanel = document.getElementById('chat-panel');

    if (!btnFiles) return;

    const reset = () => {
      if (sidebar) {
        sidebar.classList.remove('translate-x-0');
        sidebar.classList.add('-translate-x-full');
      }
      if (chatPanel) {
        chatPanel.classList.remove('translate-x-0');
        chatPanel.classList.add('translate-x-full');
      }
      if (overlay) overlay.classList.add('hidden');

      [btnFiles, btnChat, btnView].forEach((b) => {
        if (b) {
          b.classList.remove('text-primary', 'font-bold', 'bg-hover');
          b.classList.add('text-text-muted');
        }
      });
    };

    const activate = (btn: HTMLElement | null) => {
      if (!btn) return;
      btn.classList.remove('text-text-muted');
      btn.classList.add('text-primary', 'font-bold', 'bg-hover');
    };

    btnFiles.onclick = () => {
      reset();
      activate(btnFiles);
      if (sidebar) {
        sidebar.classList.remove('-translate-x-full');
        sidebar.classList.add('translate-x-0');
      }
      if (overlay) overlay.classList.remove('hidden');
    };

    if (btnChat) {
      btnChat.onclick = () => {
        reset();
        activate(btnChat);
        if (chatPanel) {
          chatPanel.classList.remove('translate-x-full');
          chatPanel.classList.add('translate-x-0');
        }
        if (overlay) overlay.classList.remove('hidden');
      };
    }

    if (btnView) {
      btnView.onclick = () => {
        reset();
        activate(btnView);
      };
    }

    if (overlay) {
      overlay.onclick = () => {
        reset();
        activate(btnView);
      };
    }
  }

  private _bindCommandPaletteShortcut(): void {
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        this.commandPalette.toggle();
      }
    });
  }

  private _bindSudoToggle(): void {
    const btnSudo = document.getElementById('btn-sudo');
    if (btnSudo) {
      btnSudo.onclick = () => this._toggleSudoMode();
    }
  }

  private async _toggleSudoMode(): Promise<void> {
    if (this.isSudoMode) {
      this.isSudoMode = false;
      this.activePrincipal = USER_PRINCIPAL;
      this._updateSudoUI();
      if (window.AppUI) window.AppUI.notify(t('shell.sudo.disabled'), 'info');
    } else {
      const res = await window.AppUI?.showMessageBox({
        title: t('shell.sudo.dialogTitle'),
        message: t('shell.sudo.dialogMessage'),
        type: 'warning',
        buttons: [
          { label: t('common.cancel'), value: false, style: 'normal', isCancel: true },
          { label: t('shell.sudo.confirm'), value: true, style: 'danger', isDefault: true },
        ],
      });
      if (res && res.action) {
        this.isSudoMode = true;
        this.activePrincipal = SYSTEM_PRINCIPAL;
        this._updateSudoUI();
        if (window.AppUI) window.AppUI.notify(t('shell.sudo.enabled'), 'warning');
      }
    }
  }

  /**
   * ゲストとホストの境界のスイッチ（T-0838）。切り替えるのは人だけ（このボタン）。AI の道具・設定・ゲストの API には口が無い。
   * 表示は ProcessManager の状態と、同一オリジンの旗で動いている iframe から描く（押した記録からは描かない）。
   */
  private _bindGuestOriginToggle(processManager: ProcessManager): void {
    const btn = document.getElementById('btn-guest-origin');
    if (!btn) return;
    if (!GUEST_SAME_ORIGIN_SWITCH) {
      btn.remove();
      return;
    }
    let busy = false;
    btn.onclick = async () => {
      if (busy) return;
      busy = true;
      try {
        await this._toggleGuestOrigin(processManager);
      } finally {
        busy = false;
        this._updateGuestOriginUI(processManager);
      }
    };
    const refresh = () => this._updateGuestOriginUI(processManager);
    processManager.on('process_spawned', refresh);
    processManager.on('process_killed', refresh);
    processManager.on('guest_origin_changed', refresh);
    refresh();
  }

  private async _toggleGuestOrigin(processManager: ProcessManager): Promise<void> {
    const on = processManager.isGuestSameOrigin() || processManager.sameOriginPids().length > 0;
    if (!on) {
      const res = await window.AppUI?.showMessageBox({
        title: t('shell.guestOrigin.enableTitle'),
        message: t('shell.guestOrigin.enableMessage'),
        type: 'warning',
        buttons: [
          { label: t('common.cancel'), value: false, style: 'normal', isCancel: true },
          { label: t('shell.guestOrigin.enableConfirm'), value: true, style: 'danger', isDefault: true },
        ],
      });
      if (!res || res.action !== true) return;
      await processManager.setGuestSameOrigin(true);
      if (window.AppUI) window.AppUI.notify(t('shell.guestOrigin.enabled'), 'warning');
      return;
    }
    const res = await window.AppUI?.showMessageBox({
      title: t('shell.guestOrigin.disableTitle'),
      message: t('shell.guestOrigin.disableMessage'),
      type: 'info',
      checkbox: { label: t('shell.guestOrigin.reloadHost'), defaultChecked: true },
      buttons: [
        { label: t('common.cancel'), value: false, style: 'normal', isCancel: true },
        { label: t('shell.guestOrigin.disableConfirm'), value: true, style: 'primary', isDefault: true },
      ],
    });
    if (!res || res.action !== true) return;
    // ホストは Service Worker を使わない。ホストの範囲に在る登録は、境界を外している間にゲストが置いたもの
    await unregisterHostServiceWorkers(location.href);
    if (res.checkboxChecked) {
      // 状態はメモリにだけ在るので、読み直せば全ゲストが opaque で起き、ホストの実行環境も作り直される
      location.reload();
      return;
    }
    await processManager.setGuestSameOrigin(false);
    if (window.AppUI) window.AppUI.notify(t('shell.guestOrigin.disabled'), 'info');
  }

  private _updateGuestOriginUI(processManager: ProcessManager): void {
    const btn = document.getElementById('btn-guest-origin');
    if (!btn) return;
    const on = processManager.isGuestSameOrigin() || processManager.sameOriginPids().length > 0;
    btn.classList.toggle('text-error', on);
    btn.classList.toggle('bg-error/10', on);
    btn.classList.toggle('text-text-muted', !on);
    btn.classList.toggle('hover:text-warning', !on);
    bindText(btn, on ? 'shell.guestOrigin.disable' : 'shell.guestOrigin.enable', undefined, 'title');
  }

  private _updateSudoUI(): void {
    const btn = document.getElementById('btn-sudo');
    if (!btn) return;

    if (this.isSudoMode) {
      btn.classList.add('text-error', 'bg-error/10');
      btn.classList.remove('text-text-muted', 'hover:text-warning');
      bindText(btn, 'shell.sudo.disable', undefined, 'title');
      btn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 11V7a4 4 0 118 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z"></path></svg>`;
    } else {
      btn.classList.remove('text-error', 'bg-error/10');
      btn.classList.add('text-text-muted', 'hover:text-warning');
      bindText(btn, 'shell.sudo.enable', undefined, 'title');
      btn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"></path></svg>`;
    }
  }
}

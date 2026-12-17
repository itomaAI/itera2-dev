/**
 * src/shell/services/MaintenanceDaemon.ts
 * Itera OS v2: OS Cron & Daemon Manager
 */

import type { ProcessManager } from '../windowing/ProcessManager';
import { OS_MOVER } from '../windowing/processGate';
import type { SystemLogger } from '../../core/state/SystemLogger';
import type { AppRegistry } from '../../core/sys/AppRegistry';

export class MaintenanceDaemon {
  private processManager: ProcessManager;
  private logger: SystemLogger;
  private appRegistry: AppRegistry;

  constructor(processManager: ProcessManager, logger: SystemLogger, appRegistry: AppRegistry) {
    this.processManager = processManager;
    this.logger = logger;
    this.appRegistry = appRegistry;
  }

  public async start(): Promise<void> {
    await this._startInitialDaemons();

    // Initial run
    this._performDailyMaintenance();

    // Run every 24 hours
    setInterval(
      () => {
        this._performDailyMaintenance();
      },
      24 * 60 * 60 * 1000,
    );
  }

  private async _startInitialDaemons(): Promise<void> {
    try {
      // 🔴 services.json を直接読まない。登録簿を併せた値を持つのは AppRegistry だけ（読み手はここに一本化する）。
      // Itera: 登録簿は層（配信 → 利用者）になっていて、ここが直読みだと、利用者が `autoStart: false` を
      // 自分の層に置いても配信のデーモンが起動し続ける（T-0447 で見つけた穴）。
      // ミャク楽: 利用者の登録簿（paths.json の user.appRegistry）のデーモンもここで起動する。特権は付かない
      // （特権は登録簿ではなく、配信物の特権の表が決める）。
      const services = this.appRegistry.getAllServices();
      for (const svc of services) {
        // 新スキーマ: id が指定されており、autoStart が true のものだけを起動
        if (svc.id && svc.path && svc.autoStart) {
          try {
            await this.processManager.spawn(OS_MOVER, { pid: svc.id, path: svc.path, type: 'daemon' });
          } catch (e) {
            // 1 本が壊れていても他は起動する（利用者のデーモンで起こりうる）
            console.warn(`[MaintenanceDaemon] Failed to start service "${svc.id}" (${svc.path})`, e);
          }
        }
      }
    } catch (e) {
      console.warn('[MaintenanceDaemon] Failed to start background services', e);
    }
  }

  private async _performDailyMaintenance(): Promise<void> {
    try {
      let purged = 0;
      if (this.logger) {
        purged = await this.logger.purgeOldLogs(7);
      }

      // 索引の控え（system/backups/index_auto_backup.json）は書かない（T-1390）。
      // 起動のたびに全ノードを 1 本の JSON にして VFS に書いていたが、読み戻す所が無く、
      // VFS の中に置くので索引が消えたときには読めなかった。手の書き出しと復元はシステム画面に在る。

      if (purged > 0) {
        console.log(`[MaintenanceDaemon] Daily maintenance completed. Purged ${purged} old logs.`);
      } else {
        console.log(`[MaintenanceDaemon] Daily maintenance completed.`);
      }
    } catch (e) {
      console.error('[MaintenanceDaemon] Daily maintenance failed:', e);
    }
  }
}

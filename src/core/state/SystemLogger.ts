/**
 * src/core/state/SystemLogger.ts
 * Itera OS v2: System Logger
 */

import type { VfsService } from '../vfs/VfsService';
import { SYSTEM_PRINCIPAL, type VfsStat } from '../vfs/types';

/**
 * 1 本のログの大きさの上限（T-1391）。
 *
 * 追記（VfsService.appendFile）はファイル全体の書き直しである（中身を全部読み、足して、全体を新しい版として書き、
 * 全体のハッシュを計算する）。1 本が大きくなるほど 1 回の追記が重くなり、道具のログが 1 日で 91 MB になった日には、
 * 記録 1 件ごとに 91 MB を読み書きしていた。その日のファイルがこの大きさ以上になったら、`<日付>.<n>.jsonl` に
 * 改名して新しいファイルを始める。1 回の追記の費用は、この上限と足す分で頭打ちになる。
 */
export const LOG_FILE_MAX_BYTES = 1024 * 1024;

export class SystemLogger {
  private vfs: VfsService;
  private baseDir = 'system/logs';
  private logBuffer: Map<string, any[]> = new Map();
  private flushTimerId: ReturnType<typeof setTimeout> | null = null;

  constructor(vfs: VfsService) {
    this.vfs = vfs;
  }

  private _getDateString(): string {
    return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  }

  /**
   * 汎用ロギングメソッド。メモリにバッファリングし、無音になってから一括で追記する。
   * @param category ログのカテゴリ (例: 'system', 'usage', 'error')
   * @param payload 記録したい任意のデータオブジェクト
   */
  async log(category: string, payload: any): Promise<void> {
    if (!category || !payload) return;

    if (!this.logBuffer.has(category)) {
      this.logBuffer.set(category, []);
    }

    const entry = {
      timestamp: new Date().toISOString(),
      ...payload,
    };

    this.logBuffer.get(category)!.push(entry);

    if (this.flushTimerId !== null) {
      clearTimeout(this.flushTimerId);
    }

    this.flushTimerId = setTimeout(() => {
      this._flush();
    }, 2000);
  }

  private async _flush(): Promise<void> {
    const bufferToFlush = this.logBuffer;
    this.logBuffer = new Map();
    this.flushTimerId = null;

    const dateStr = this._getDateString();

    for (const [category, entries] of bufferToFlush.entries()) {
      if (entries.length === 0) continue;

      const dir = `${this.baseDir}/${category}`;
      const path = `${dir}/${dateStr}.jsonl`;
      const chunk = entries.map((entry) => JSON.stringify(entry)).join('\n');

      await this._rotateIfFull(dir, dateStr);
      try {
        await this.vfs.appendFile(SYSTEM_PRINCIPAL, path, chunk, {
          system: true,
        });
      } catch (e) {
        console.error(`[SystemLogger] Failed to write batched logs to ${path}:`, e);
      }
    }
  }

  /**
   * その日のファイルが上限（LOG_FILE_MAX_BYTES）以上なら、`<日付>.<n>.jsonl` に改名する（n は 1 から・古い順）。
   * 次の追記が新しい `<日付>.jsonl` を作る ＝ 素の名前は、いつもその日のいちばん新しい部分である
   * （「直近の出来事は `<日付>.jsonl` の末尾」という読み方が、区切った後もそのまま通る）。
   *
   * n は置き場に在る名前から導く（覚えない。再読み込みをまたいでも続きの番号になる）。
   * 改名に失敗しても追記は続ける（ログを落とさない。そのファイルは次の回にまた試す）。
   */
  private async _rotateIfFull(dir: string, dateStr: string): Promise<void> {
    const path = `${dir}/${dateStr}.jsonl`;
    try {
      if (!this.vfs.exists(SYSTEM_PRINCIPAL, path)) return;
      if (this.vfs.stat(SYSTEM_PRINCIPAL, path).size < LOG_FILE_MAX_BYTES) return;

      let last = 0;
      for (const p of this.vfs.listFiles(SYSTEM_PRINCIPAL, { path: dir }) as string[]) {
        const m = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.(\d+)\.jsonl$/.exec(p);
        if (m && m[1] === dateStr) last = Math.max(last, Number(m[2]));
      }
      await this.vfs.rename(SYSTEM_PRINCIPAL, path, `${dir}/${dateStr}.${last + 1}.jsonl`);
    } catch (e) {
      console.warn(`[SystemLogger] Failed to rotate ${path}:`, e);
    }
  }

  /**
   * 指定した日数より古いログファイルをVFSから削除する。
   * @param days 保持する日数
   * @returns 削除したファイル数
   */
  async purgeOldLogs(days: number = 7): Promise<number> {
    let count = 0;
    try {
      const threshold = Date.now() - days * 24 * 60 * 60 * 1000;

      if (!this.vfs.exists(SYSTEM_PRINCIPAL, this.baseDir)) return 0;

      const files = this.vfs.listFiles(SYSTEM_PRINCIPAL, {
        path: this.baseDir,
        recursive: true,
        detail: true,
      }) as VfsStat[];

      for (const file of files) {
        if (file.kind === 'file' && file.path.endsWith('.jsonl')) {
          if (file.updatedAt < threshold) {
            try {
              // permanent: true でゴミ箱を経由せず完全削除
              await this.vfs.deleteFile(SYSTEM_PRINCIPAL, file.path, {
                permanent: true,
              });
              count++;
            } catch (e) {
              console.warn(`[SystemLogger] Failed to purge log: ${file.path}`, e);
            }
          }
        }
      }

      if (count > 0) {
        console.log(`[SystemLogger] Purged ${count} old log files.`);
      }
    } catch (e) {
      console.warn('[SystemLogger] Purge failed:', e);
    }
    return count;
  }
}

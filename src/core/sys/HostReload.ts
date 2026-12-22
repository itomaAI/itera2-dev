/**
 * src/core/sys/HostReload.ts
 * ゲストが頼むホストのページの読み直し（MetaOS.host.reload。T-1440）。
 *
 * ■ 規則
 * - 読み直しは、走っている生成・道具・アプリのエンジン・タイマーを全部切る。だから preferences.allowGuestReload が true の
 *   ときだけ、ルートのエンジンに仕えるプロセスからだけ受ける。この設定は、誤って呼ばれても動かないための線（既定は無効）。
 *   ゲストも updateConfig でこの値を書けるので、利用者の許しの保証ではない
 * - 受けたらすぐ返し、ルートのエンジンが空いてから読み直す。空かないまま maxWaitSec を過ぎたら取りやめ、会話に 1 行置く
 * - 読み直しの後の知らせは、sessionStorage の控えから作る（会話の履歴を材料にしない）
 *
 * ■ 「空いた」の見分け
 * Engine.status() の busy も scheduled も false で、走っている道具（hasToolsInFlight）も無いとき。見るのはエンジンの知らせ
 * （loop_stop・turn_end）が来たときで、タイマーで見張らない（裏のタブのタイマーは 1 分刻みまで絞られる）。
 * - status() だけでは足りない: 道具を待たずに起きる方針（realtime）では、次の束を投げると、前の束の返っていない道具が
 *   status() から消える。そこで読み直すと、その結果が失われる
 * - loop_stop は回の中（まだ running）で出る。回が終わりきる（settled）のを待ってから status() を見る
 * - 連続実行の上限で止まった後に返った道具の結果では、loop_stop が出ない。その結果の turn_end で拾う
 *
 * 判定は全部ここに置く。DOM には触らない（時計・控えの置き場・読み直しは引数で受ける）。
 */

/** 控えの鍵（sessionStorage）。読み直しをまたぎ、タブを閉じれば消える */
export const HOST_RELOAD_KEY = 'itera_host_reload';

/**
 * 起動の終わりからこの時間は依頼を断る。
 * 理由: 起動した直後に読み直しを頼むプロセス（自動起動のデーモンなど）が在ると、読み直しの輪になり、利用者に抜ける手が無い。
 * 変えてよい条件: 起動に失敗したときの逃げ道（セーフモードなど）が出来たら、外すか短くしてよい。
 */
export const MIN_UPTIME_MS = 60_000;

const NOTE_MAX = 500;
const DEFAULT_WAIT_SEC = 120;
const MAX_WAIT_SEC = 600;

export interface HostReloadOptions {
  /** 読み直しの後に、ルートの AI を起こすか（既定 false） */
  wake?: boolean;
  /** 読み直しの後の知らせに載せる覚え書き（500 文字まで） */
  note?: string;
  /** エンジンが空くのを待つ長さ（秒。既定 120・上限 600） */
  maxWaitSec?: number;
}

export interface HostReloadAccepted {
  ok: true;
  /** 読み直しは、ルートのエンジンが空いた後に起きる */
  pending: true;
}

/** 頼んだプロセスと、それが仕えるエンジン（プロセスの記録に無ければ null） */
export interface HostReloadCaller {
  pid: string;
  engine: string | null;
}

/** ルートのエンジンの束（EngineBundle が満たす）のうち、ここで使う分 */
interface RootBundle {
  readonly id: string;
  readonly engine: {
    status(): { busy: boolean; scheduled: boolean };
    hasToolsInFlight(): boolean;
    settled(): Promise<void>;
  };
  on(event: 'loop_stop' | 'turn_end', callback: () => void): void;
  post(
    role: 'system',
    content: string,
    meta: { type: string; eventType: string; trigger_llm: boolean },
  ): Promise<unknown>;
}

export interface HostReloadDeps {
  /** preferences.allowGuestReload の値をそのまま返す */
  allowed: () => unknown;
  /** 控えの置き場（sessionStorage）。使えない環境では触るだけで投げるので、関数で受ける */
  store: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  now: () => number;
  reload: () => void;
  /** 読み直しの前に、書き残し（会話の保存の予約）を書ききる */
  flush: () => Promise<void>;
  /** 利用者に見える通知 */
  notify: (message: string) => void;
  /** いま動いている OS の版 */
  version: string;
  root: RootBundle;
  minUptimeMs?: number;
}

interface ReloadNote {
  v: 1;
  requestedAt: string;
  pid: string;
  wake: boolean;
  note: string;
  fromVersion: string;
}

interface PendingReload {
  pid: string;
  maxWaitSec: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
}

export class HostReload {
  private readonly deps: HostReloadDeps;
  private readonly minUptimeMs: number;
  /** 起動が終わった時刻。終わるまでは null */
  private bootedAt: number | null = null;
  private pending: PendingReload | null = null;
  /** 読み直しを始めた。ページが消えるまでの間に来た知らせでは、もう何もしない */
  private reloading = false;

  constructor(deps: HostReloadDeps) {
    this.deps = deps;
    this.minUptimeMs = deps.minUptimeMs ?? MIN_UPTIME_MS;
    const check = () => void this._reloadIfIdle();
    deps.root.on('loop_stop', check);
    deps.root.on('turn_end', check);
  }

  /** 起動の終わりに 1 度呼ぶ。60 秒の線はここから数え、前のページが残した控えがあれば会話に知らせる */
  onBooted(): void {
    this.bootedAt = this.deps.now();
    const note = this._takeNote();
    if (!note) return;
    const { version } = this.deps;
    const lines = [
      `The page was reloaded. Requested by ${note.pid} at ${note.requestedAt}.`,
      `OS version: ${note.fromVersion === version ? version : `${note.fromVersion} → ${version}`}`,
    ];
    if (note.note) lines.push(`Note: ${note.note}`);
    this._post('host_reloaded', lines, note.wake);
  }

  /** 依頼を受ける。受けられなければ理由を付けて投げる（何も残さない） */
  request(caller: HostReloadCaller, opts: unknown): HostReloadAccepted {
    if (this.deps.allowed() !== true) {
      throw new Error('host.reload: disabled (preferences.allowGuestReload is not true).');
    }
    if (caller.engine !== this.deps.root.id) {
      throw new Error('host.reload: only processes that serve the root engine can request a reload.');
    }
    const { wake, note, maxWaitSec } = parseOptions(opts);
    const now = this.deps.now();
    const uptime = this.bootedAt === null ? 0 : now - this.bootedAt;
    if (uptime < this.minUptimeMs) {
      const left = Math.ceil((this.minUptimeMs - uptime) / 1000);
      throw new Error(
        `host.reload: refused during the first ${this.minUptimeMs / 1000} s after boot. Try again in ${left} s.`,
      );
    }
    if (this.pending || this.reloading) {
      throw new Error(`host.reload: a reload is already pending${this.pending ? ` (${this.pending.pid})` : ''}.`);
    }

    const record: ReloadNote = {
      v: 1,
      requestedAt: new Date(now).toISOString(),
      pid: caller.pid,
      wake,
      note,
      fromVersion: this.deps.version,
    };
    try {
      this.deps.store().setItem(HOST_RELOAD_KEY, JSON.stringify(record));
    } catch (e) {
      throw new Error(`host.reload: sessionStorage is not available (${(e as Error)?.message ?? e}).`);
    }
    this.pending = {
      pid: caller.pid,
      maxWaitSec,
      deadline: now + maxWaitSec * 1000,
      timer: setTimeout(() => this._cancel(), maxWaitSec * 1000),
    };
    this.deps.notify(`Reload requested by ${caller.pid}. The page reloads when the agent is idle.`);
    void this._reloadIfIdle();
    return { ok: true, pending: true };
  }

  /** 空いていれば読み直す。空いていなければ何もしない（次の知らせでまた呼ばれる） */
  private async _reloadIfIdle(): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    await this.deps.root.engine.settled();
    if (!this._isIdleFor(pending)) return;
    try {
      await this.deps.flush();
    } catch (e) {
      console.warn('[HostReload] Flush before reload failed:', e);
    }
    // 書いている間に動き出していたら、次に空くまで待つ
    if (!this._isIdleFor(pending)) return;
    clearTimeout(pending.timer);
    this.pending = null;
    this.reloading = true;
    this.deps.reload();
  }

  private _isIdleFor(pending: PendingReload): boolean {
    if (this.pending !== pending) return false;
    // 裏のタブではタイマーが遅れる。期限を過ぎてから空いたのなら、取りやめる
    if (this.deps.now() >= pending.deadline) {
      this._cancel();
      return false;
    }
    const { engine } = this.deps.root;
    const { busy, scheduled } = engine.status();
    return !busy && !scheduled && !engine.hasToolsInFlight();
  }

  private _cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending = null;
    this._removeNote();
    this._post(
      'host_reload_cancelled',
      [
        `The page reload requested by ${pending.pid} was cancelled: the agent was not idle within ${pending.maxWaitSec} s.`,
      ],
      false,
    );
  }

  private _post(eventType: string, lines: string[], wake: boolean): void {
    this.deps.root
      .post('system', `<event type="${eventType}">\n${lines.join('\n')}\n</event>`, {
        type: 'event_log',
        eventType,
        trigger_llm: wake,
      })
      .catch((e) => console.warn(`[HostReload] Could not place ${eventType}:`, e));
  }

  /** 控えを読み、先に消してから返す。無い・壊れているなら null */
  private _takeNote(): ReloadNote | null {
    try {
      const raw = this.deps.store().getItem(HOST_RELOAD_KEY);
      if (raw === null) return null;
      this._removeNote();
      return parseNote(raw);
    } catch {
      return null;
    }
  }

  private _removeNote(): void {
    try {
      this.deps.store().removeItem(HOST_RELOAD_KEY);
    } catch {
      /* 使えない環境では控えも無い */
    }
  }
}

function parseOptions(opts: unknown): Required<HostReloadOptions> {
  if (opts === undefined) opts = {};
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
    throw new Error('host.reload: opts must be an object.');
  }
  const { wake = false, note = '', maxWaitSec = DEFAULT_WAIT_SEC } = opts as Record<string, unknown>;
  if (typeof wake !== 'boolean') throw new Error('host.reload: wake must be a boolean.');
  if (typeof note !== 'string' || note.length > NOTE_MAX) {
    throw new Error(`host.reload: note must be a string of at most ${NOTE_MAX} characters.`);
  }
  if (typeof maxWaitSec !== 'number' || !(maxWaitSec > 0 && maxWaitSec <= MAX_WAIT_SEC)) {
    throw new Error(`host.reload: maxWaitSec must be a number greater than 0 and at most ${MAX_WAIT_SEC}.`);
  }
  return { wake, note, maxWaitSec };
}

/** 控えの文字列を読む。JSON でなければ投げ、形が違えば null */
function parseNote(raw: string): ReloadNote | null {
  const n = JSON.parse(raw) as Partial<ReloadNote> | null;
  const ok =
    n?.v === 1 &&
    typeof n.requestedAt === 'string' &&
    typeof n.pid === 'string' &&
    typeof n.wake === 'boolean' &&
    typeof n.note === 'string' &&
    typeof n.fromVersion === 'string';
  return ok ? (n as ReloadNote) : null;
}

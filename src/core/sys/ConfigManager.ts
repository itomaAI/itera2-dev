/**
 * src/core/sys/ConfigManager.ts
 * Itera OS v2: System Configuration Manager
 */

import type { VfsService } from '../vfs/VfsService';
import type { VfsEventBus } from '../vfs/VfsEventBus';
import { isMountChangeOver } from '../vfs/ProviderManager';
import { readForRewrite } from './readForRewrite';
import { SYSTEM_PRINCIPAL } from '../vfs/types';
import { CONFIG_LAYERS } from '../../config/config_layers';
import { DEFAULT_LOCALE } from '../../config/config_layers';
import { EMPTY_GUEST_PATHS, normalizeGuestPaths, type GuestPaths } from './GuestPaths';

/**
 * 自律ループで連続実行できるツール回数の既定の上限。
 * `preferences.maxContinuousTools` が未設定・不正なときはこの値へ倒す。
 */
export const DEFAULT_MAX_CONTINUOUS_TOOLS = 50;

export interface OsConfig {
  preferences: {
    username: string;
    agentName: string;
    language: string;
    autoUpdateSystemFiles: boolean;
    /** 自律ループで連続実行できるツール回数の上限。0 以下で無制限。 */
    maxContinuousTools: number;
    /**
     * チャットに描かないイベントの種類（`MetaOS.ai.log(message, type)` の type）。
     * 例: ["tool_available", "info"]。履歴には常に残り AI には届く。「利用者に見せない」だけ
     * （T-0246。ミャク楽は tool_available と info を隠して配る）。
     */
    hiddenEventTypes?: string[];
    /** アプリをまたぐ「戻る／進む」をブラウザの戻る・進むと連動させる（既定 true。T-0453）。妙なら false で切る */
    navBrowserSync?: boolean;
    /**
     * 会話のセッション履歴に残す件数（T-0613）。空にした／切り替えた会話を IndexedDB に退避し、
     * 最後に触った順でこの件数を超えた分を消す。未設定・不正は 10（sessionArchive.DEFAULT_SESSION_HISTORY_KEEP）
     */
    sessionHistoryKeep?: number;
    /**
     * 起動時、クラウドのアダプタが 1 つも繋がっていなければ同期の画面（SyncModal）を開く（T-0778）。
     * true のときだけ。キーが無ければ出さない —— itera2-dev は置かず、itera2 は配布既定で true。
     * 同期を要らない人は画面のチェックで切る（user 層に false が入る）
     */
    promptCloudSignIn?: boolean;
    /**
     * VFS のノード（ファイル＋フォルダ）の数の上限（T-0830）。warn 以上で知らせ、max を超える新規作成を断る。
     * 未設定なら既定（10 万・20 万。config/constants.ts の VFS_NODE_LIMITS）。配信の preferences.json には書かない。
     * 正の整数でない欄は既定へ、warn > max なら warn = max（core/vfs/nodeLimits.ts。配線は値をそのまま渡す）
     */
    vfsNodeLimits?: { warn?: number; max?: number };
    /**
     * ゲストが頼むホストのページの読み直し（MetaOS.host.reload。T-1440）を受けるか。true のときだけ受ける。
     * 誤って呼ばれても動かないための線（キーが無ければ無効）。ゲストも updateConfig でこの値を書けるので、
     * 利用者の許しの保証ではない。配信の preferences.json には書かない
     */
    allowGuestReload?: boolean;
  };
  appearance: {
    theme: string;
    locale?: string;
    typography?: {
      uiFont: string;
      monoFont: string;
      fontSize: string;
      /** 会話本文（ユーザー入力とIteraの発話）の寸法。既定尺での px 値をキーにする。 */
      chatBodySize?: string;
      /** 機構レイヤ（LLM生出力・システムログ）の書体。'mono' | 'sans' */
      systemFont?: string;
      /** 機構レイヤの寸法。既定尺での px 値をキーにする。 */
      systemFontSize?: string;
    };
    layout?: { animations: boolean; homePath?: string };
    /**
     * 一覧の並びの上書き。名前 → 重み（小さいほど先。既定 0）。
     * 配信の既定（system / local を後ろ、trash をいちばん下）に **重ねて** 効く。
     * 既定を外したいときは、その名前に 0 を書く。実装は src/shell/panels/nodeOrder.ts。
     */
    sortWeight?: Record<string, number>;
    /**
     * 最上位の記号の上書き。名前 → 絵文字。配信の既定（system ⚙️ / trash 🗑️ / agent ✨）に
     * **重ねて** 効く。最上位にだけ効く（深いところで名前を見ると、
     * `user/docs/system` のような普通のフォルダまで歯車になる）。
     */
    rootIcons?: Record<string, string>;
  };
  llm: { model: string; [key: string]: any };
  network: { proxyUrl: string; allowCredentialsWithProxy: boolean };
  /**
   * ゲスト空間の場所（`system/config/paths.json`。T-0614）。読む側は `paths()` を使う（整えた形で返る）。
   * 🔴 層の場所（`user.config` / `user.registry` / `user.locales`）は起動時に system 層の値で固定される。
   * ここに見えるのは層を重ねた値だが、層そのものはこの値では動かない。
   */
  paths: GuestPaths;
  [category: string]: any;
}

/** ホーム画面の既定。**ここが唯一の置き場**（読む側は `ConfigManager.homePath()` を使う。T-0316 / T-0533） */
export const DEFAULT_HOME_PATH = 'system/apps/home.html';

const DEFAULT_CONFIG: OsConfig = {
  preferences: {
    username: 'User',
    agentName: 'Itera',
    language: 'English',
    autoUpdateSystemFiles: true,
    maxContinuousTools: DEFAULT_MAX_CONTINUOUS_TOOLS,
    hiddenEventTypes: [],
    promptCloudSignIn: false,
  },
  appearance: {
    theme: 'system/themes/light.json',
    locale: DEFAULT_LOCALE,
    typography: {
      uiFont: 'system-ui',
      monoFont: 'monospace',
      fontSize: 'medium',
      chatBodySize: '14',
      systemFont: 'mono',
      systemFontSize: '12',
    },
    layout: { animations: true, homePath: DEFAULT_HOME_PATH },
  },
  llm: { model: 'gemini-3.8-flash' },
  network: {
    proxyUrl: 'https://corsproxy.io/?',
    allowCredentialsWithProxy: false,
  },
  // 既定は「何も知らない形」。配布物の形（memory/ data/ …）をコードに置かない（T-0614）
  paths: JSON.parse(JSON.stringify(EMPTY_GUEST_PATHS)),
};

/**
 * 分類の名前として受け付けるか。名前はそのままファイル名（`<分類>.json`）になるので、
 * パスとして読まれうる文字（`/`・`.` など）を許さない（T-0553）。
 */
export function isValidConfigCategory(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name);
}

/**
 * 設定の変更を受け取る側。
 * `changed` には**値が実際に変わったカテゴリ**だけが入る（書き直されただけのものは入らない）。
 */
export type ConfigUpdateListener = (config: OsConfig, changed: ReadonlySet<string>) => void;

export class ConfigManager {
  private vfs: VfsService;
  private cache: OsConfig;
  /** 読む順。後が勝つ。書き先は最後（`src/config/config_layers.ts`）。 */
  private readonly configDirs: readonly string[];
  private listeners: ConfigUpdateListener[] = [];
  /** 層から読み終えた分類（控えの値がファイルを反映している分類）。T-0553 */
  private readonly loaded = new Set<string>();
  /** 読んでいる途中の分類。同時に来た `ensure` を 1 回の読み込みにまとめる */
  private readonly loading = new Map<string, Promise<unknown>>();
  /** 分類ごとの、流れている `update` の最後の 1 つ。同じ分類の update は、前のが終わってから流す */
  private readonly updating = new Map<string, Promise<void>>();

  constructor(vfs: VfsService, eventBus: VfsEventBus, layers: readonly string[] = CONFIG_LAYERS) {
    this.vfs = vfs;
    // 空で渡されても動けなくならないようにする（層が無い＝コードの既定だけ、ではなく必ず 1 層は持つ）
    this.configDirs = layers.length > 0 ? [...layers] : [...CONFIG_LAYERS];
    // ディープコピーで初期化
    this.cache = JSON.parse(JSON.stringify(DEFAULT_CONFIG));

    // VFSの変更を監視し、設定ファイルが更新されたら再ロードする
    eventBus.subscribe(async (events) => {
      const filenames = new Set<string>();
      for (const event of events) {
        if (this.configDirs.some((dir) => event.path.startsWith(`${dir}/`)) && event.path.endsWith('.json')) {
          // apps.json と services.json は別のマネージャが扱うので無視
          const filename = event.path.split('/').pop();
          if (filename === 'apps.json' || filename === 'services.json') continue;

          filenames.add(filename!);
        }
      }
      // マウント表が変わった（プロバイダが名乗った・外れた）: その下に在る層は、読めるかどうかが変わる。
      // 起動のときは、同期のプロバイダが名乗る前に層を読むので、中身が手元に無い層はそこで飛ばされている（T-1432）。
      // 何も覚えずに、知っている分類を読み直す（値が変わらなければ、下の番人が知らせない）
      if (events.some((event) => isMountChangeOver(event, this.configDirs))) {
        for (const category of [...Object.keys(DEFAULT_CONFIG), ...this.loaded]) filenames.add(`${category}.json`);
      }
      if (filenames.size === 0) return;
      const loadPromises = Array.from(filenames, (filename) => this._loadCategory(filename));

      // 「ファイルが書かれた」ではなく「値が変わった」ときだけ知らせる（T-0304）。
      // 旧値と新値を同時に持つのはここだけなので、この判定はここにしか置けない。
      // 購読者ごとに同じ番人を書かせると、書き忘れた購読者が黙って空回りする。
      const results = await Promise.all(loadPromises);
      const changed = new Set(results.filter((r) => r.changed).map((r) => r.category));
      if (changed.size > 0) this._notify(changed);
    });
  }

  /**
   * 起動時にすべての設定ファイルをロードする
   */
  async loadAll(): Promise<void> {
    const categories = Object.keys(DEFAULT_CONFIG);
    for (const category of categories) {
      await this._loadCategory(`${category}.json`);
    }
  }

  /**
   * 単一のカテゴリ（ファイル）を非同期でロードし、キャッシュを更新する。
   *
   * @returns どのカテゴリを読んだかと、値が変わったかどうか
   *   （書き直されただけ＝内容が同じなら changed: false）
   */
  private async _loadCategory(filename: string): Promise<{ category: string; changed: boolean }> {
    const category = filename.replace('.json', '');
    const previous = this.cache[category];

    const next = await this._mergeLayers(category, filename, this.configDirs.length);

    this.cache[category] = next;
    this.loaded.add(category);
    return { category, changed: !this._isEqual(previous, next) };
  }

  /**
   * コードの既定に、層を `count` 個ぶん順に重ねた値を作る。
   *
   * **壊れている層は飛ばす。** その層だけを無かったことにし、そこまでに積んだ値は保つ。
   * （層ごとに読むので「1 つ壊れたら全部既定に戻る」にはしない。）
   */
  private async _mergeLayers(category: string, filename: string, count: number): Promise<any> {
    let acc = DEFAULT_CONFIG[category] ? JSON.parse(JSON.stringify(DEFAULT_CONFIG[category])) : {};
    for (const dir of this.configDirs.slice(0, count)) {
      const path = `${dir}/${filename}`;
      try {
        if (!this.vfs.exists(SYSTEM_PRINCIPAL, path)) continue;
        const content = await this.vfs.readFile(SYSTEM_PRINCIPAL, path);
        acc = this._deepMerge(acc, JSON.parse(content));
      } catch (e) {
        console.warn(`[ConfigManager] Failed to load or parse ${path}. Skipping this layer.`, e);
      }
    }
    return acc;
  }

  /**
   * `base` に重ねたときに `next` になる最小の差分。
   *
   * 🔴 **層に書くのは差分だけである。** 併合した全体を書くと、
   * その時点の下位の値が写しとして固まり、**あとから既定が変わっても届かなくなる**
   * （層に分けた意味が消える）。同じ値に戻した項目は、差分から落ちて「上書きしていない」に戻る。
   */
  private _deepDiff(base: any, next: any): any {
    if (!this._isObject(base) || !this._isObject(next)) return next;
    const out: any = {};
    for (const key of Object.keys(next)) {
      const b = base[key];
      const n = next[key];
      if (this._isEqual(b, n)) continue;
      out[key] = this._isObject(b) && this._isObject(n) ? this._deepDiff(b, n) : n;
    }
    return out;
  }

  /**
   * 設定が変わったときに呼ばれる。第 2 引数は**値が変わったカテゴリの名前**。
   *
   * 何が変わったかを知っているのはここなので、それを伝える。
   * 自分に関わる変化かどうかを決めるのは購読者の側であり（依存を知るのは購読者だけ）、
   * 中間の配線が代わりに決めてはいけない（T-0304）。
   */
  onUpdate(callback: ConfigUpdateListener): () => void {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter((cb) => cb !== callback);
    };
  }

  private _notify(changed: Set<string>): void {
    this.listeners.forEach((cb) => cb(this.cache, changed));
  }

  /**
   * ホーム画面のパス。**既定値はここ（DEFAULT_CONFIG）だけが持つ**（T-0316 / T-0533）。
   * 以前は読む側 11 か所がそれぞれ `|| 'apps/home.html'` を持ち、既定を変えると黙って食い違った。
   * 設定が空文字のとき（設定画面で欄を空にしたとき）も既定へ落とす。
   */
  homePath(): string {
    const v = this.cache.appearance?.layout?.homePath;
    return typeof v === 'string' && v.trim() ? v.trim() : DEFAULT_HOME_PATH;
  }

  /**
   * ゲスト空間の場所（`paths.json` を層で重ねて整えたもの。T-0614）。**読む側はこれだけを使う。**
   * 無い鍵・壊れた値は null（推測しない）。層の場所は起動時に固定されていて、ここの値では動かない。
   */
  paths(): GuestPaths {
    return normalizeGuestPaths(this.cache.paths).paths;
  }

  /**
   * 分類の値を、層から読んだうえで返す（T-0553）。
   *
   * 起動時に読むのは既定の分類（DEFAULT_CONFIG）だけで、それ以外の分類はファイルが書かれるまで控えに無い。
   * 控えにあるかどうかで「その分類があるか」を決めると、同じファイルが
   * 「その回のうちに書かれたか」で読めたり読めなかったりする。在否を知っているのはファイルの層なので、
   * 控えに無ければここで層を探しに行く。どの層にも無ければ `{}`（ファイルは作らない）。
   *
   * 既定以外の分類を読む側は、`get()` の前にこれを通すこと。
   */
  async ensure(category: string): Promise<any> {
    if (!isValidConfigCategory(category)) {
      throw new Error(`Invalid config category: ${JSON.stringify(category)}`);
    }
    if (!this.loaded.has(category)) {
      let pending = this.loading.get(category);
      if (!pending) {
        pending = this._loadCategory(`${category}.json`).finally(() => this.loading.delete(category));
        this.loading.set(category, pending);
      }
      await pending;
    }
    return this.cache[category];
  }

  /**
   * 控えの値をそのまま返す（同期）。既定の分類は起動時に読んである。
   * **それ以外の分類は `ensure()` を通してから**（通していなければ undefined のことがある）。
   */
  get(): OsConfig;
  get<K extends keyof OsConfig>(category: K): OsConfig[K];
  get(category?: keyof OsConfig): any {
    return category ? this.cache[category] : this.cache;
  }

  /**
   * 設定を更新し、VFSに書き込む。
   *
   * 書く前に書き先の層（最後の層）を読み直し、**読んだ値に**更新を重ねる（T-1432）。控えには重ねない:
   * 控えは最後に読めたときの写しで、書き先の層を読めなかった起動（層は同期の下に在りうる。中身が手元に無く、
   * 担当のプロバイダがまだ居ない）では、その層の値を持っていない。そこへ重ねて書くと、層に在った設定を消す。
   * 書き先の層が在るのに読めなかったら、何も書かずに失敗を返す（控えも変えない）。
   *
   * 同じ分類への update は 1 つずつ流す（読んでから書くまでの間に別の update が同じ層を読むと、先の更新が消える）。
   */
  async update(category: keyof OsConfig, updates: any): Promise<void> {
    const name = String(category);
    const previous = this.updating.get(name) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this._updateNow(name, updates));
    this.updating.set(name, run);
    try {
      await run;
    } finally {
      if (this.updating.get(name) === run) this.updating.delete(name);
    }
  }

  private async _updateNow(category: string, updates: any): Promise<void> {
    // 分類の名前の検査。まだ読んでいない分類は、ここで読む（下の「値が変わったか」を比べる元になる）
    await this.ensure(category);

    // 書き先は最後の層。書くのは**その下までを重ねた値との差分だけ**。
    const filename = `${category}.json`;
    const writeDir = this.configDirs[this.configDirs.length - 1];
    const path = `${writeDir}/${filename}`;
    const below = await this._mergeLayers(category, filename, this.configDirs.length - 1);

    // 書き先の層を読み直す。無い → 下の層までの値から始める／在るのに読めない → ここで投げる（何も書かない）／
    // 中身が壊れている → 読み込みのときと同じく飛ばす（この書き込みで作り直される）
    const content = await readForRewrite(this.vfs, path, `Config ${JSON.stringify(category)} was not saved`);
    let current = below;
    if (content !== null) {
      try {
        current = this._deepMerge(below, JSON.parse(content));
      } catch (e) {
        console.warn(`[ConfigManager] ${path} is not valid JSON. Rewriting it.`, e);
      }
    }
    const next = this._deepMerge(current, updates);
    const toWrite = this._deepDiff(below, next);
    try {
      await this.vfs.writeFile(SYSTEM_PRINCIPAL, path, JSON.stringify(toWrite, null, 2), {
        overwrite: true,
        system: true,
      });
    } catch (e) {
      console.error(`[ConfigManager] Failed to save config to ${path}`, e);
      throw e;
    }

    // 書けてから控えを替える。値を変えた者が知らせる。この書き込みで飛ぶ VFS イベントは、
    // そのときすでにキャッシュが新しいので「変わらなかった」と判定されて黙る（T-0304）。
    const before = this.cache[category];
    this.cache[category] = next;
    this.loaded.add(category);
    if (!this._isEqual(before, next)) this._notify(new Set([category]));
  }

  /**
   * 値としての同一性。キーの並びは見ない。
   *
   * JSON 文字列どうしの比較にすると、同じ値でも並びが違うだけで「変わった」になる。
   * 設定は人が書き換えるファイルなので、並びは動く。
   */
  private _isEqual(a: any, b: any): boolean {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;

    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      return a.every((v, i) => this._isEqual(v, b[i]));
    }

    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && this._isEqual(a[k], b[k]));
  }

  /**
   * ユーティリティ: オブジェクトのディープマージ
   */
  private _deepMerge(target: any, source: any): any {
    return mergeConfig(target, source);
  }

  private _isObject(item: any): boolean {
    return item && typeof item === 'object' && !Array.isArray(item);
  }
}

/**
 * 設定を重ねる規則（深い併合）。`source` が持っている鍵だけ勝ち、入れ子のオブジェクトは中まで重ねる。
 * 配列と値は置き換える。どちらも書き換えない。
 * 設定の層（ConfigManager）と、エンジンごとの上書き（`engineConfig.ts`）が同じ規則を使う。
 */
export function mergeConfig(target: any, source: any): any {
  const isObject = (item: any): boolean => item && typeof item === 'object' && !Array.isArray(item);
  const output = { ...target };
  if (isObject(target) && isObject(source)) {
    Object.keys(source).forEach((key) => {
      if (isObject(source[key])) {
        if (!(key in target)) {
          Object.assign(output, { [key]: source[key] });
        } else {
          output[key] = mergeConfig(target[key], source[key]);
        }
      } else {
        Object.assign(output, { [key]: source[key] });
      }
    });
  }
  return output;
}

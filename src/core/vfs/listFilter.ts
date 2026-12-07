/**
 * src/core/vfs/listFilter.ts
 * 列挙の絞り込みの指定（T-1389 の B）: name・exclude・orderBy・limit を読んで確かめる
 *
 * 値はゲストから来る（`MetaOS.fs.list(path, opts)` の opts がそのまま届く）。
 * 型が違う・空の文字列・空の配列・orderBy が 2 つ以外・limit が正の整数でないときは EINVAL（黙って無視しない）。
 * undefined は「指定なし」。null は型違い。
 */

import { VfsError } from './VfsError';

/** ファイル名の模様 1 つ。test(name) が「当たる」を返す（RegExp と同じ口。中は正規表現の後戻りを持たない） */
export interface NameMatcher {
  test(name: string): boolean;
}

export interface ListFilter {
  /** ファイル名の模様（どれかに当たれば返す）。null なら絞らない */
  names: NameMatcher[] | null;
  /** 歩かない部分木（正規化した VFS のパス）。null なら無し */
  exclude: Set<string> | null;
  orderBy: 'path' | 'updatedAt';
  /** 先頭 n 件。null なら全部 */
  limit: number | null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 模様 → 照合。`*` だけが特別（0 字以上の任意の字）で、ほかは字のとおり。名前の全体に当てる。
 * 大文字と小文字は区別しない（Unicode の単純な大小の畳み込み。`u` と `i`）。
 *
 * `^p0.*p1.*p2$` の正規表現にはしない（ゲストから来る模様で後戻りが膨らみ、`*` 5 つ・200 字で 20 秒を超えた）。
 * `*` で割った部分（字のとおり）を順に当てる: 頭の部分は名前の頭に（sticky）、間の部分は前の終わりより後ろで
 * いちばん左の出現を（`*` だけの模様では、左から貪欲に取って正しい）、最後の部分は名前の末尾に、間の終わり以降で。
 * 部分ごとの照合は `*` を持たない正規表現（`iu`）なので、畳み込みは前と同じで、後戻りで膨らまない。
 * 一致の終わりは正規表現の結果（index＋長さ）から取る（畳み込みで UTF-16 の長さが変わると仮定しない）。
 */
export function namePattern(glob: string): NameMatcher {
  const parts = glob.split('*');
  if (parts.length === 1) {
    const whole = new RegExp(`^(?:${escapeRe(glob)})$`, 'iu');
    return { test: (name) => whole.test(name) };
  }
  const headPart = parts[0];
  const tailPart = parts[parts.length - 1];
  const head = headPart === '' ? null : new RegExp(escapeRe(headPart), 'iuy');
  const mids = parts
    .slice(1, -1)
    .filter((p) => p !== '')
    .map((p) => new RegExp(escapeRe(p), 'iug'));
  const tail = tailPart === '' ? null : new RegExp(`(?:${escapeRe(tailPart)})$`, 'iug');
  return {
    test(name: string): boolean {
      let pos = 0;
      if (head) {
        head.lastIndex = 0;
        const m = head.exec(name);
        if (!m) return false;
        pos = m.index + m[0].length;
      }
      for (const mid of mids) {
        mid.lastIndex = pos;
        const m = mid.exec(name);
        if (!m) return false;
        pos = m.index + m[0].length;
      }
      if (tail) {
        tail.lastIndex = pos;
        if (!tail.exec(name)) return false;
      }
      return true;
    },
  };
}

function stringList(key: string, v: unknown): string[] {
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : null;
  if (!list) throw new VfsError('EINVAL', `list: '${key}' must be a string or an array of strings`);
  if (list.length === 0) throw new VfsError('EINVAL', `list: '${key}' must not be an empty array`);
  for (const s of list) {
    if (typeof s !== 'string') throw new VfsError('EINVAL', `list: '${key}' must be a string or an array of strings`);
    if (s === '') throw new VfsError('EINVAL', `list: '${key}' must not contain an empty string`);
  }
  return list;
}

/**
 * 指定を読む。何も指定が無ければ null（今までの列挙と 1 つも変わらない道を通す）。
 * normalizePath は exclude のパスを VFS の形にそろえる（先頭・末尾の /、. と ..）。
 */
export function parseListFilter(
  options: { name?: unknown; exclude?: unknown; orderBy?: unknown; limit?: unknown },
  normalizePath: (p: string) => string,
): ListFilter | null {
  const { name, exclude, orderBy, limit } = options;
  if (name === undefined && exclude === undefined && orderBy === undefined && limit === undefined) return null;

  const names = name === undefined ? null : stringList('name', name).map(namePattern);

  let excludeSet: Set<string> | null = null;
  if (exclude !== undefined) {
    excludeSet = new Set();
    for (const raw of stringList('exclude', exclude)) {
      const p = normalizePath(raw);
      // '/' や '.' は根になる。根を除くと何も返らないので、書き損じとして断る
      if (p === '') throw new VfsError('EINVAL', `list: 'exclude' must not name the root ('${raw}')`);
      excludeSet.add(p);
    }
  }

  if (orderBy !== undefined && orderBy !== 'path' && orderBy !== 'updatedAt') {
    throw new VfsError('EINVAL', `list: 'orderBy' must be 'path' or 'updatedAt'`);
  }

  if (limit !== undefined && !(typeof limit === 'number' && Number.isInteger(limit) && limit > 0)) {
    throw new VfsError('EINVAL', `list: 'limit' must be a positive integer`);
  }

  return {
    names,
    exclude: excludeSet,
    orderBy: (orderBy as 'path' | 'updatedAt' | undefined) ?? 'path',
    limit: (limit as number | undefined) ?? null,
  };
}

/** path がどれかの除く部分木（そのパス自身か、その下）に入るか */
export function isExcluded(path: string, exclude: Set<string>): boolean {
  if (exclude.has(path)) return true;
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    if (exclude.has(path.slice(0, i))) return true;
  }
  return false;
}

/**
 * 並べた後の先頭 limit 件だけを持つ（全部を並べてから切るのと同じ結果）。
 * 同じ順位（cmp が 0）の物は、先に来た物が前（Array#sort が安定なのと同じ）。
 * limit が大きいときは、全部を持って並べてから切る（挿入の費用が勝つため）。
 */
export class TopN<T> {
  private items: T[] = [];
  private readonly cmp: (a: T, b: T) => number;
  private readonly limit: number | null;
  private readonly bounded: boolean;

  constructor(cmp: (a: T, b: T) => number, limit: number | null) {
    this.cmp = cmp;
    this.limit = limit;
    this.bounded = limit !== null && limit <= TopN.BOUNDED_MAX;
  }

  static readonly BOUNDED_MAX = 256;

  push(item: T): void {
    if (!this.bounded) {
      this.items.push(item);
      return;
    }
    const items = this.items;
    const n = this.limit!;
    // 満ちていて、末尾より前に来ない（同じ順位を含む）なら入らない
    if (items.length >= n && this.cmp(item, items[items.length - 1]) >= 0) return;
    // 上側の境（同じ順位の物の後ろ）へ入れる
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.cmp(item, items[mid]) < 0) hi = mid;
      else lo = mid + 1;
    }
    items.splice(lo, 0, item);
    if (items.length > n) items.pop();
  }

  result(): T[] {
    if (this.bounded) return this.items;
    const sorted = this.items.sort(this.cmp);
    return this.limit !== null && sorted.length > this.limit ? sorted.slice(0, this.limit) : sorted;
  }
}

/**
 * src/shell/core/storageIndicator.ts
 * 画面の容量の表示（エクスプローラの上の Storage の帯）と、ノードの数の線を越えたときの知らせ（T-0830）。
 *
 * - 段は「バイトの段」と「数の段」の悪いほう（ok < warn < error）
 *   バイト: 80% 超で warn・95% 超で error（従来どおり）／数: warn 以上で warn・max 以上で error
 * - 数が warn より下なら、文字と帯の幅は従来のまま（バイトだけ）。warn 以上で数も文字に出し、
 *   幅はバイトと数の割合の大きいほう。ツールチップには常に両方
 * - 知らせは、数が線（warn・max）を**下から越えたとき**に 1 回だけ。同じ線（同じ値）では繰り返さない。
 *   起動が済むまで（arm の前）に見た「既に越えている線」は知らせ済みとして控えるだけ
 * 🔴 投げない: usage や nodes が無い・壊れているときは、数の部分を出さないだけ（起動を止めない）。
 */
import { t } from '../../i18n/i18n';

export type StorageLevel = 'ok' | 'warn' | 'error';

const RANK: Record<StorageLevel, number> = { ok: 0, warn: 1, error: 2 };

export interface NodeCounts {
  used: number;
  warn: number;
  max: number;
}

export interface StorageView {
  text: string;
  tooltip: string;
  level: StorageLevel;
  barPercent: number;
  /** 文字に数を出しているか */
  showNodes: boolean;
}

export function worseLevel(a: StorageLevel, b: StorageLevel): StorageLevel {
  return RANK[a] >= RANK[b] ? a : b;
}

export function byteLevel(percent: unknown): StorageLevel {
  const p = typeof percent === 'number' ? percent : NaN;
  if (p > 95) return 'error';
  if (p > 80) return 'warn';
  return 'ok';
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** usage.nodes を読む。無い・壊れているなら null（投げない） */
export function readNodes(usage: unknown): NodeCounts | null {
  try {
    const n = usage && typeof usage === 'object' ? (usage as { nodes?: unknown }).nodes : undefined;
    if (!n || typeof n !== 'object') return null;
    const { used, warn, max } = n as Record<string, unknown>;
    if (!isCount(used) || !isCount(warn) || !isCount(max) || max <= 0) return null;
    return { used, warn: Math.min(warn, max), max };
  } catch {
    return null;
  }
}

export function nodeLevel(nodes: NodeCounts | null): StorageLevel {
  if (!nodes) return 'ok';
  if (nodes.used >= nodes.max) return 'error';
  if (nodes.used >= nodes.warn) return 'warn';
  return 'ok';
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

/**
 * 帯の文字の数は短く（1 万以上は 150.2k・200k）。帯は左の欄の幅（約 230px）に 1 行で収める。正確な数はツールチップに。
 */
export function compactCount(n: number): string {
  const r = Math.round(n);
  if (r < 10_000) return r.toLocaleString('en-US');
  if (r < 1_000_000) return `${(r / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(r / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** 帯の文字・ツールチップ・段・幅を決める（DOM に触らない） */
export function storageView(usage: unknown): StorageView {
  const u = (usage && typeof usage === 'object' ? usage : {}) as Record<string, unknown>;
  const used = typeof u.used === 'number' && Number.isFinite(u.used) ? u.used : 0;
  const max = typeof u.max === 'number' && Number.isFinite(u.max) && u.max > 0 ? u.max : 0;
  const percent =
    typeof u.percent === 'number' && Number.isFinite(u.percent)
      ? u.percent
      : max
        ? Math.min(100, (used / max) * 100)
        : 0;
  const usedMB = (used / 1024 / 1024).toFixed(1);
  const maxMB = (max / 1024 / 1024).toFixed(1);

  const nodes = readNodes(usage);
  const nLevel = nodeLevel(nodes);
  const level = worseLevel(byteLevel(percent), nLevel);
  const showNodes = !!nodes && nLevel !== 'ok';

  let text = `${usedMB} / ${maxMB} MB`;
  let barPercent = percent;
  if (showNodes && nodes) {
    // 数を足すときは、MB の上限の小数を落として 1 行に収める（4096.0 → 4096）
    text = `${usedMB} / ${Math.round(max / 1024 / 1024)} MB · ${compactCount(nodes.used)} / ${compactCount(nodes.max)} files`;
    barPercent = Math.max(percent, Math.min(100, (nodes.used / nodes.max) * 100));
  }
  const tooltip = nodes
    ? t('storage.tooltip', {
        usedMb: usedMB,
        maxMb: maxMB,
        nodes: fmt(nodes.used),
        nodesMax: fmt(nodes.max),
        nodesWarn: fmt(nodes.warn),
      })
    : t('storage.tooltipBytes', { usedMb: usedMB, maxMb: maxMB });
  return { text, tooltip, level, barPercent, showNodes };
}

/** 帯の要素に描く（従来の updateStorageUI と同じ class の付け外し） */
export function renderStorage(bar: HTMLElement, text: HTMLElement, view: StorageView): void {
  text.textContent = view.text;
  text.title = view.tooltip;
  bar.title = view.tooltip;
  bar.style.width = `${view.barPercent}%`;

  bar.classList.remove('bg-primary', 'bg-warning', 'bg-error', 'animate-pulse');
  text.classList.remove('text-error', 'font-bold');

  if (view.level === 'error') {
    bar.classList.add('bg-error', 'animate-pulse');
    text.classList.add('text-error', 'font-bold');
  } else if (view.level === 'warn') {
    bar.classList.add('bg-warning');
  } else {
    bar.classList.add('bg-primary');
  }
}

export interface NodeLineCrossing {
  line: 'warn' | 'max';
  used: number;
  max: number;
}

/**
 * 数が線を下から越えたことを、1 本の線（値）につき 1 回だけ返す。
 * arm() の前に見た「越えている線」は、知らせずに控える（起動のとき既に越えていた）。
 */
export class NodeLineNotifier {
  private notified = new Set<string>();
  private armed = false;

  arm(): void {
    this.armed = true;
  }

  observe(nodes: NodeCounts | null): NodeLineCrossing | null {
    if (!nodes) return null;
    const crossed: Array<'warn' | 'max'> = [];
    if (nodes.used >= nodes.warn) crossed.push('warn');
    if (nodes.used >= nodes.max) crossed.push('max');
    const fresh = crossed.filter((line) => !this.notified.has(`${line}:${line === 'warn' ? nodes.warn : nodes.max}`));
    for (const line of crossed) this.notified.add(`${line}:${line === 'warn' ? nodes.warn : nodes.max}`);
    if (!this.armed || fresh.length === 0) return null;
    const line = fresh.includes('max') ? 'max' : 'warn';
    return { line, used: nodes.used, max: nodes.max };
  }
}

/** 知らせの文（短く・事実だけ） */
export function crossingMessage(c: NodeLineCrossing): string {
  return t(c.line === 'max' ? 'storage.nodesFull' : 'storage.nodesWarn', { used: fmt(c.used), max: fmt(c.max) });
}

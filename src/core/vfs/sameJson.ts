/**
 * src/core/vfs/sameJson.ts
 * 2 つの JSON の値が、値として同じか（T-1433）
 *
 * オブジェクトの鍵の並びは見ない（並びは書き手で変わる。文字列にして比べると、並びが違うだけで「違う」になる）。
 * 配列は並びも見る。値が undefined の鍵は、無い鍵と同じに扱う（JSON に書くと落ちるので）。
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  if (keys.length !== Object.keys(bo).filter((k) => bo[k] !== undefined).length) return false;
  for (const k of keys) {
    if (bo[k] === undefined || !sameJson(ao[k], bo[k])) return false;
  }
  return true;
}

/**
 * src/core/vfs/copyJson.ts
 * JSON.parse(JSON.stringify(v)) と同じ物を、文字列を経ずに作る（T-1389）
 *
 * listFiles の detail は 1 件ごとに flags・acl を「繋がっていない写し」で返す（返した物を書き換えても索引が変わらない）。
 * 前は JSON の往復で写していたが、全件の列挙では 1 件ごとの文字列化・解釈が重い。
 *
 * ★ 結果は JSON の往復と同じでなければならない（外から見える挙動を変えない）。
 *   null・真偽・文字列・有限の数・配列・素のオブジェクトだけで出来た値は、ここで同じ物を作る
 *   （オブジェクトの値が undefined の鍵は落とす・-0 は 0 になる、も JSON と同じ）。
 *   それ以外を 1 つでも含む値（undefined そのもの・関数・Date・NaN・配列の中の undefined・`__proto__` の鍵・深すぎる入れ子など）は、
 *   前と同じ JSON の往復に落とす。結果も、投げる物（undefined → SyntaxError、循環 → TypeError）も前と同じになる。
 */

const FALLBACK = Symbol('fallback');
const MAX_DEPTH = 64;

function tryCopy(v: unknown, depth: number): unknown {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return FALLBACK;
    return v === 0 ? 0 : v;
  }
  if (typeof v !== 'object' || depth > MAX_DEPTH) return FALLBACK;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) return FALLBACK;
      const x = tryCopy(v[i], depth + 1);
      if (x === FALLBACK) return FALLBACK;
      out[i] = x;
    }
    return out;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return FALLBACK;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    if (k === '__proto__') return FALLBACK;
    const raw = (v as Record<string, unknown>)[k];
    if (raw === undefined) continue;
    const x = tryCopy(raw, depth + 1);
    if (x === FALLBACK) return FALLBACK;
    out[k] = x;
  }
  return out;
}

export function copyJson<T>(v: T): T {
  const r = tryCopy(v, 0);
  return (r === FALLBACK ? JSON.parse(JSON.stringify(v)) : r) as T;
}

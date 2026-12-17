/**
 * src/core/sys/readForRewrite.ts
 * これから書き直すファイルを読む（T-1432）
 *
 * 無ければ null（呼び手は空から作る）。**在るのに読めなかったら投げる。** 読めないファイルは「無い」でも「空」でもない:
 * 同期の下のファイルは、中身が手元に無く、取り寄せられなかった（担当のプロバイダがまだ居ない など）だけのことが在る。
 * それを空として書き直すと、そこに在った内容を消し、同期の下ならそれが広がる。呼び手は何も書かずに、この失敗を返す。
 *
 * 投げる失敗は、どのファイルを読めなかったかと、もとの理由を文に入れ、もとの符号（ESTUB など）を保つ。
 * 中身が壊れている（JSON として読めない）かどうかは、ここでは見ない（どう扱うかは呼び手の決め）。
 */

import { SYSTEM_PRINCIPAL } from '../vfs/types';

/** 読む相手に求める最小の口（VfsService が満たす） */
export interface RewriteSource {
  exists(principal: typeof SYSTEM_PRINCIPAL, path: string): boolean;
  readFile(principal: typeof SYSTEM_PRINCIPAL, path: string): Promise<string>;
}

/** @param subject 失敗の文の頭（何が出来なかったか。例: `Registry "apps" was not updated`） */
export async function readForRewrite(vfs: RewriteSource, path: string, subject: string): Promise<string | null> {
  if (!vfs.exists(SYSTEM_PRINCIPAL, path)) return null;
  try {
    return await vfs.readFile(SYSTEM_PRINCIPAL, path);
  } catch (e) {
    const cause = e instanceof Error ? e.message : String(e);
    const err = new Error(`${subject}: ${path} could not be read, so nothing was written. ${cause}`);
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === 'string') (err as Error & { code?: string }).code = code;
    throw err;
  }
}

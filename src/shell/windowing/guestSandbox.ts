/**
 * src/shell/windowing/guestSandbox.ts
 * Itera OS v2: ゲストの iframe に与える権限（T-0785）
 *
 * 原理: **ゲストはホストと同一オリジンではない。** sandbox に `allow-same-origin` を付けないので、ゲストの文書は
 * opaque origin（`self.origin === "null"`）になり、ホストの `localStorage` / IndexedDB / OPFS / DOM、ホストが作った
 * blob URL には届かない。ゲストがホストから受け取れるものは `MetaOS`（postMessage）だけである。
 * 二段起動（T-0784）はこの前提で組んである: 資源はゲストが自分のオリジンで object URL にする。
 *
 * 2026-08-04 の評価では「`allow-same-origin` は誰も決定していない」（blob URL のコンパイラの実装上の選択が、
 * 信頼境界を後から確定させていた）。T-0758〜T-0770 で測ったうえで外した。
 */

/**
 * sandbox の旗。
 * - allow-scripts / allow-forms / allow-modals: アプリとして動くのに要る
 * - allow-popups: `target=_blank`・`window.open`
 * - allow-popups-to-escape-sandbox: 開いた先（外のサイト）に sandbox を継がせない。無いと外のサイトが opaque origin で開いて壊れる
 * - allow-downloads: `a[download]` で保存できるように（T-0345）
 * `allow-same-origin` は付けない（上）。例外は人が境界を外している間だけ（下の `GUEST_SANDBOX_SAME_ORIGIN`）。
 */
export const GUEST_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';

/**
 * 境界を外したときの旗（T-0838）。上に `allow-same-origin` を足しただけ。
 * ゲストの文書は srcdoc なので、この旗でホストのオリジンを継ぐ —— ホストの `localStorage` / IndexedDB / OPFS / DOM に届き、
 * 自分の iframe の sandbox を外すこともできる。使うのは、人がホストの画面で境界を外している間だけ
 * （`ProcessManager.setGuestSameOrigin`・配布物の可否は `src/config/guest_origin_policy.ts`）。
 */
export const GUEST_SANDBOX_SAME_ORIGIN = `${GUEST_SANDBOX} allow-same-origin`;

/** 起動するゲストに与える旗。同一オリジンは配布物が許すときだけ（許さなければ引数によらず opaque） */
export function guestSandbox(sameOrigin: boolean, allowed: boolean): string {
  return sameOrigin && allowed ? GUEST_SANDBOX_SAME_ORIGIN : GUEST_SANDBOX;
}

/** その iframe が同一オリジンの旗で作られたか（表示は記録ではなく、iframe そのものから描く） */
export function isSameOriginFrame(iframe: { getAttribute(name: string): string | null } | null | undefined): boolean {
  const flags = (iframe?.getAttribute('sandbox') ?? '').split(/\s+/);
  return flags.includes('allow-same-origin');
}

/**
 * Permissions Policy（`allow` 属性）で iframe に委ねる機能。
 * - clipboard-write: 「コピー」ボタンの `navigator.clipboard.writeText`。既定の allowlist は `self` で、opaque origin は
 *   決して `self` に当たらないので、委ねないと Chromium では利用者の操作があっても拒まれる（Firefox は委ねなくても通る。
 *   2026-11-09 に Chromium 149 / Firefox 151 で実測）。読み（clipboard-read）は渡さない —— アプリがクリップボードを
 *   読む必要は無く、貼り付けは利用者の操作（paste イベント）で届く。
 * - local-network / loopback-network / local-network-access: ゲストの中から、ローカルネットワーク（プライベート IP・
 *   tailnet など）とこの機械自身（127.0.0.1）のサーバーへ `fetch` する（Local Bridge のデーモン、手元のサーバーを叩くアプリ）。
 *   Chromium 系の Local Network Access は、公開のサイトからのこの通信を利用者の許可の後ろに置く。既定の allowlist は
 *   `self` で、opaque origin は決して `self` に当たらないので、委ねないと、利用者がホストのサイトに許可していても拒まれる
 *   （T-0872。2026-11-17 に Chromium で実測: 委ねない opaque は拒否・委ねると通る・利用者が「ブロック」ならどちらも拒否）。
 *   許可するかを決めるのは利用者のままで、問われるのはホストのオリジンに対して。ゲストは `MetaOS.net.fetch`（ホストが
 *   代わりに fetch する）でも同じ先に届くので、委ねても届く範囲は広がらない。
 *   名前が 3 つあるのは版の違い: `local-network-access` は 2 つをまとめた旧名で、新しい版は 2 つに分けた名前も知る。
 *   下の `guestAllow` が、そのブラウザが知っている名前だけを並べる。
 * - autoplay: アプリが、利用者の操作を待たずに音を出す（読み上げ・通知音・声で話すアプリ）。Chromium 系は、別オリジンの
 *   iframe では、その iframe の中を利用者が操作するまで音つきの再生を止める（ホストの画面への操作は数えない）。委ねると、
 *   ホストへの操作がゲストの分として数えられる。2026-12-01 に Chromium 151 で、委ねていない opaque の枠の policy に
 *   autoplay が無いことを見た（T-0971）。どんな場合でも鳴ることまでは追わない —— 鳴らなければ、利用者がアプリの中を
 *   1 度クリックすれば足りる（山内さんの決め）。Firefox は下の `guestAllow` が空を返すので、変わらない。
 * カメラ・マイク（camera / microphone）は委ねない。委ねても opaque origin の getUserMedia はブラウザが断るので
 * （Chromium `SecurityError: Invalid security origin`／Firefox `NotAllowedError`。T-0971 で実測）、効かない。
 * ゲストへは、ホストが取った流れを `MetaOS.device.openStream` で渡す（src/api/DeviceStreams.ts）。
 */
export const GUEST_ALLOW_FEATURES = [
  'clipboard-write',
  'autoplay',
  'local-network',
  'loopback-network',
  'local-network-access',
] as const;

/**
 * `allow` 属性の値。ブラウザが名前を知っている機能だけを並べる（知らない名前を書くと Firefox は iframe ごとに警告を出す）。
 * 何を知っているかは `document.featurePolicy.features()` が答える。答えが無いブラウザでは空（何も委ねない）。
 */
export function guestAllow(doc: Document = document): string {
  const policy = (doc as any).featurePolicy ?? (doc as any).permissionsPolicy;
  const known: string[] = typeof policy?.features === 'function' ? policy.features() : [];
  return GUEST_ALLOW_FEATURES.filter((f) => known.includes(f))
    .map((f) => `${f} *`)
    .join('; ');
}

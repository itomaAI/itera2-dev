/**
 * src/shell/media/DeviceStreamIndicator.ts
 * Itera OS v2: どのプロセスがカメラ・マイクを使っているかの表示と、止める口（T-0971）
 *
 * ブラウザの許可はホストのオリジンに付くので、1 度許可するとどのゲスト（窓の無いデーモンも）でも流れを開ける。
 * だから、開いている間はホストの画面に必ず出し、ここから止められるようにする（2026-12-01 山内さんの決め）。
 * 描く材料は流れの表（`DeviceStreams.list()`）だけで、ここは状態を持たない。表が変わるたびに描き直す。
 * レイアウト（下の帯は狭い画面で隠れる）に依らないよう、画面の隅に浮かせる。
 */

import type { OpenStreamRow } from '../../api/DeviceStreams';
import { t } from '../../i18n/i18n';

export interface DeviceStreamSource {
  list(): OpenStreamRow[];
  stop(pid: string, id: string): boolean;
}

const ID = 'device-stream-indicator';

export class DeviceStreamIndicator {
  private readonly source: DeviceStreamSource;
  private readonly labelOf: (pid: string) => string;
  private readonly root: HTMLElement;

  constructor(source: DeviceStreamSource, labelOf: (pid: string) => string, root: HTMLElement = document.body) {
    this.source = source;
    this.labelOf = labelOf;
    this.root = root;
  }

  refresh(): void {
    const rows = this.source.list();
    let box = this.root.querySelector<HTMLElement>(`#${ID}`);
    if (rows.length === 0) {
      box?.remove();
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.id = ID;
      box.className = 'fixed bottom-8 left-3 z-[9000] flex flex-col items-start gap-1 select-none';
      this.root.appendChild(box);
    }
    box.replaceChildren(...rows.map((row) => this.rowOf(row)));
  }

  private rowOf(row: OpenStreamRow): HTMLElement {
    const line = document.createElement('div');
    line.className =
      'flex items-center gap-2 bg-panel border border-error/60 text-text-main text-xs rounded-full pl-3 pr-1 py-1 shadow-lg';
    line.dataset.pid = row.pid;
    line.dataset.streamId = row.id;

    const dot = document.createElement('span');
    dot.className = 'block w-2 h-2 rounded-full bg-error animate-pulse shrink-0';

    const text = document.createElement('span');
    const key =
      row.video && row.audio ? 'device.stream.both' : row.video ? 'device.stream.camera' : 'device.stream.microphone';
    text.textContent = t(key, { app: this.labelOf(row.pid) });

    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'bg-error hover:bg-error/80 text-white font-bold rounded-full px-3 py-0.5 transition';
    stop.textContent = t('device.stream.stop');
    stop.onclick = () => {
      this.source.stop(row.pid, row.id);
    };

    line.append(dot, text, stop);
    return line;
  }
}

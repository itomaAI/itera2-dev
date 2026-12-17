// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenStreamRow } from '../../api/DeviceStreams';
import { i18n } from '../../i18n/i18n';
import { DeviceStreamIndicator } from './DeviceStreamIndicator';

/**
 * src/shell/media/DeviceStreamIndicator.test.ts
 * どのプロセスがカメラ・マイクを使っているかの表示と、止める口（T-0971）。
 * 流れが 1 つでも開いていれば必ず出て、無くなれば消える。止めるボタンは、その行の流れだけを止める。
 */

function world(initial: OpenStreamRow[]) {
  let rows = initial;
  const stop = vi.fn((_pid: string, _id: string) => true);
  const indicator = new DeviceStreamIndicator({ list: () => rows, stop }, (pid) => `App of ${pid}`);
  return {
    indicator,
    stop,
    set: (next: OpenStreamRow[]) => {
      rows = next;
    },
    box: () => document.getElementById('device-stream-indicator'),
    lines: () => Array.from(document.querySelectorAll('#device-stream-indicator > div')) as HTMLElement[],
  };
}

const row = (pid: string, id: string, video: boolean, audio: boolean): OpenStreamRow => ({
  pid,
  id,
  video,
  audio,
  since: 0,
});

beforeEach(() => {
  // ミャク楽の辞書の初期値は ja。画面の文を見る試験なので英語にそろえる
  i18n.set('en', {});
  document.body.innerHTML = '';
});

describe('DeviceStreamIndicator', () => {
  it('流れが無ければ何も出さない', () => {
    const w = world([]);
    w.indicator.refresh();
    expect(w.box()).toBeNull();
  });

  it('流れごとに 1 行。誰が何を使っているかを書く', () => {
    const w = world([row('cam', 'a', true, false), row('mic', 'b', false, true), row('both', 'c', true, true)]);
    w.indicator.refresh();
    expect(w.lines().map((l) => l.querySelector('span:nth-of-type(2)')!.textContent)).toEqual([
      'App of cam is using the camera',
      'App of mic is using the microphone',
      'App of both is using the camera and the microphone',
    ]);
    expect(w.lines().map((l) => l.querySelector('button')!.textContent)).toEqual(['Stop', 'Stop', 'Stop']);
  });

  it('止めるボタンは、その行の流れだけを止める', () => {
    const w = world([row('p1', 'a', true, false), row('p2', 'b', false, true)]);
    w.indicator.refresh();
    w.lines()[1].querySelector('button')!.click();
    expect(w.stop.mock.calls).toEqual([['p2', 'b']]);
  });

  it('表が変わったら描き直し、無くなったら消える（重ねて出さない）', () => {
    const w = world([row('p1', 'a', true, false)]);
    w.indicator.refresh();
    w.indicator.refresh();
    expect(document.querySelectorAll('#device-stream-indicator')).toHaveLength(1);
    expect(w.lines()).toHaveLength(1);
    w.set([row('p1', 'a', true, false), row('p1', 'b', false, true)]);
    w.indicator.refresh();
    expect(w.lines()).toHaveLength(2);
    w.set([]);
    w.indicator.refresh();
    expect(w.box()).toBeNull();
  });

  it('プロセスの名前は文字として入れる（HTML として解釈しない）', () => {
    const rows = [row('p1', 'a', true, false)];
    const indicator = new DeviceStreamIndicator({ list: () => rows, stop: () => true }, () => '<img src=x onerror=1>');
    indicator.refresh();
    expect(document.querySelector('#device-stream-indicator img')).toBeNull();
    expect(document.getElementById('device-stream-indicator')!.textContent).toContain('<img src=x onerror=1>');
  });
});

import { describe, expect, it } from 'vitest';
import { recordedAudioType } from './AudioModal';

/**
 * src/shell/modals/AudioModal.test.ts
 * 録った音声の型は、録った器が名乗るものに従う（T-0971）。
 * 以前は `audio/webm` の決め打ちで、Firefox では中身が Ogg なのに WebM と名乗っていた。
 */
describe('recordedAudioType', () => {
  it('器の型から、パラメータを落として使う', () => {
    expect(recordedAudioType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(recordedAudioType('audio/ogg; codecs=opus')).toBe('audio/ogg');
    expect(recordedAudioType('audio/mp4')).toBe('audio/mp4');
    expect(recordedAudioType(' Audio/OGG ; codecs=opus')).toBe('audio/ogg');
  });

  it('候補の順に見て、最初に答えのあるものを使う（Firefox は器の型が空で、塊の型に答えがある）', () => {
    expect(recordedAudioType('audio/ogg; codecs=opus', '')).toBe('audio/ogg');
    expect(recordedAudioType('', 'audio/webm;codecs=opus')).toBe('audio/webm');
    expect(recordedAudioType(undefined, 'audio/mp4')).toBe('audio/mp4');
    expect(recordedAudioType('audio/ogg', 'audio/webm')).toBe('audio/ogg');
  });

  it('どれも型を答えないときだけ audio/webm', () => {
    expect(recordedAudioType()).toBe('audio/webm');
    expect(recordedAudioType('')).toBe('audio/webm');
    expect(recordedAudioType(undefined, null, ' ')).toBe('audio/webm');
  });
});

import { describe, expect, it } from 'vitest';

import { formatElapsed, isWebmMime, pickRecordingMime, recordingExtension, recordingFileName } from './mime';

describe('pickRecordingMime', () => {
  it('prefers vp9, then vp8, then generic webm, then mp4', () => {
    const only = (...supported: string[]) => pickRecordingMime((m) => supported.includes(m));
    expect(only('video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/mp4')).toBe('video/webm;codecs=vp9,opus');
    expect(only('video/webm;codecs=vp8,opus', 'video/mp4')).toBe('video/webm;codecs=vp8,opus');
    expect(only('video/webm', 'video/mp4')).toBe('video/webm');
    expect(only('video/mp4;codecs=avc1,mp4a.40.2')).toBe('video/mp4;codecs=avc1,mp4a.40.2');
    expect(only('video/mp4')).toBe('video/mp4');
    expect(only()).toBeNull();
  });

  it('treats a probe that throws as unsupported', () => {
    const calls: string[] = [];
    const mime = pickRecordingMime((m) => {
      calls.push(m);
      if (m.includes('vp9')) throw new Error('boom');
      return m === 'video/webm;codecs=vp8,opus';
    });
    expect(mime).toBe('video/webm;codecs=vp8,opus');
    expect(calls[0]).toContain('vp9');
  });
});

describe('container helpers', () => {
  it('recognises webm and mp4 with or without codecs', () => {
    expect(isWebmMime('video/webm;codecs=vp9,opus')).toBe(true);
    expect(isWebmMime('audio/webm')).toBe(true);
    expect(isWebmMime('video/mp4')).toBe(false);
    expect(recordingExtension('video/mp4;codecs=avc1')).toBe('mp4');
    expect(recordingExtension('video/webm')).toBe('webm');
    expect(recordingExtension('')).toBe('webm');
  });

  it('names the file by local time, never by room', () => {
    expect(recordingFileName(new Date(2026, 2, 4, 9, 5, 7), 'video/webm;codecs=vp9,opus')).toBe('aedes-recording-20260304-090507.webm');
    expect(recordingFileName(new Date(2026, 11, 31, 23, 59, 59), 'video/mp4')).toBe('aedes-recording-20261231-235959.mp4');
  });
});

describe('formatElapsed', () => {
  it.each([
    [0, '0:00'],
    [999, '0:00'],
    [1000, '0:01'],
    [65_000, '1:05'],
    [3_599_999, '59:59'],
    [3_600_000, '1:00:00'],
    [3_723_000, '1:02:03'],
    [36_000_000, '10:00:00'],
    [-5, '0:00'],
    [Number.NaN, '0:00'],
    [Number.POSITIVE_INFINITY, '0:00'],
  ])('%d ms -> %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });
});

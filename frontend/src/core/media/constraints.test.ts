import { describe, expect, it } from 'vitest';

import { audioLadder, buildAudioConstraints, buildDisplayConstraints, buildVideoConstraints, deviceIdConstraint, RESOLUTIONS, videoLadder } from './constraints';
import { candidateOrder, classifyMediaError, deviceChangeDelayMs, groupDevices, hasLabels, isBluetoothLabel } from './devices';
import { info, domError } from './testing/fakes';
import { DESKTOP_PLATFORM, detectPlatform, type PlatformInfo } from './types';

const mobile: PlatformInfo = { mobile: true, iosSafari: false };
const ios: PlatformInfo = { mobile: true, iosSafari: true };

describe('constraints', () => {
  it('deviceId: exact on desktop, ideal on mobile, omitted on iOS Safari', () => {
    expect(deviceIdConstraint('a', DESKTOP_PLATFORM)).toEqual({ exact: 'a' });
    expect(deviceIdConstraint('a', mobile)).toEqual({ ideal: 'a' });
    expect(deviceIdConstraint('a', ios)).toBeUndefined();
    expect(deviceIdConstraint('', DESKTOP_PLATFORM)).toBeUndefined();
  });

  it('resolution ladder spans qvga to 8K', () => {
    expect(RESOLUTIONS.qvga).toEqual({ width: 320, height: 240 });
    expect(RESOLUTIONS['8k']).toEqual({ width: 7680, height: 4320 });
    const c = buildVideoConstraints({ quality: 'fhd', fps: 60, deviceId: 'x' }, DESKTOP_PLATFORM);
    expect(c).toMatchObject({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 }, deviceId: { exact: 'x' } });
  });

  it('audio: EC/AGC plain on desktop and ideal on mobile; native NS only when RNNoise is off', () => {
    const base = { echoCancellation: true, autoGainControl: true, noiseSuppression: true, rnnoiseActive: false };
    expect(buildAudioConstraints(base, DESKTOP_PLATFORM)).toMatchObject({ echoCancellation: true, autoGainControl: true, noiseSuppression: true });
    expect(buildAudioConstraints(base, mobile)).toMatchObject({ echoCancellation: { ideal: true }, autoGainControl: { ideal: true } });
    expect(buildAudioConstraints({ ...base, rnnoiseActive: true }, DESKTOP_PLATFORM).noiseSuppression).toBe(false);
  });

  it('video ladder relaxes by degrees and ends with `true`', () => {
    const l = videoLadder({ quality: 'fhd', fps: 60, deviceId: 'x' }, DESKTOP_PLATFORM);
    expect(l[0]?.constraints).toHaveProperty('frameRate');
    expect(l[1]?.constraints).not.toHaveProperty('frameRate');
    expect(l.some((r) => !r.keepsDevice && r.constraints !== true)).toBe(true);
    expect(l.at(-1)?.constraints).toBe(true);
    expect(audioLadder({ echoCancellation: true, autoGainControl: true, noiseSuppression: true, rnnoiseActive: false }, DESKTOP_PLATFORM).at(-1)?.constraints).toBe(true);
  });

  it('display constraints: native vs max, audio off by default processing', () => {
    expect(buildDisplayConstraints({ quality: 'native', audio: false })).toEqual({ video: true, audio: false });
    const max = buildDisplayConstraints({ quality: 'max', audio: true });
    expect(max.video).toMatchObject({ width: { ideal: 3840 } });
    expect(max.audio).toMatchObject({ echoCancellation: false, noiseSuppression: false });
  });
});

describe('devices helpers', () => {
  it('classifies every error class', () => {
    const cases: [string, string][] = [
      ['NotAllowedError', 'denied'],
      ['NotFoundError', 'not-found'],
      ['OverconstrainedError', 'not-found'],
      ['NotReadableError', 'busy'],
      ['AbortError', 'busy'],
      ['TypeError', 'type'],
      ['SecurityError', 'security'],
      ['WeirdError', 'unknown'],
    ];
    for (const [name, code] of cases) expect(classifyMediaError(domError(name)).code, name).toBe(code);
    expect(classifyMediaError(domError('OverconstrainedError', 'deviceId'))).toEqual({ code: 'not-found', constraint: 'deviceId' });
    expect(classifyMediaError('nope').code).toBe('unknown');
    expect(classifyMediaError(null).code).toBe('unknown');
  });

  it('candidateOrder skips aliases, empty ids and tried ones; wanted first, default last', () => {
    const devs = [info('audioinput', 'default'), info('audioinput', 'communications'), info('audioinput', 'a'), info('audioinput', 'b'), info('audioinput', '')];
    expect(candidateOrder(devs, 'b')).toEqual(['b', 'a', undefined]);
    expect(candidateOrder(devs, undefined)).toEqual([undefined, 'a', 'b']);
    expect(candidateOrder(devs, 'default')).toEqual([undefined, 'a', 'b']);
    expect(candidateOrder(devs, 'b', new Set(['a']))).toEqual(['b', undefined]);
  });

  it('groups devices and detects empty labels before permission', () => {
    const lists = groupDevices([info('audioinput', '', ''), info('videoinput', '', ''), info('audiooutput', 'o', 'Out')]);
    expect(lists.audioinput).toHaveLength(1);
    expect(hasLabels(groupDevices([info('audioinput', '', ''), info('videoinput', '', '')]))).toBe(false);
    expect(hasLabels(lists)).toBe(true);
  });

  it('bluetooth heuristic and debounce delays', () => {
    expect(isBluetoothLabel('AirPods Pro (Bluetooth)')).toBe(true);
    expect(isBluetoothLabel('Built-in Microphone')).toBe(false);
    expect(deviceChangeDelayMs(DESKTOP_PLATFORM)).toBe(1500);
    expect(deviceChangeDelayMs(mobile)).toBe(2500);
  });

  it('detectPlatform', () => {
    expect(detectPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17 Mobile Safari/604' })).toEqual({ mobile: true, iosSafari: true });
    expect(detectPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537' })).toEqual({ mobile: true, iosSafari: false });
    expect(detectPlatform({ userAgent: 'Mozilla/5.0 (Macintosh) Chrome/120' })).toEqual({ mobile: false, iosSafari: false });
    expect(detectPlatform(undefined).mobile).toBe(false);
  });
});

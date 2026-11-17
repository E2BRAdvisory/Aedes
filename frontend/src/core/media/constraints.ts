/**
 * Pure constraint builders (01 section 5.10): resolution ladder qvga..8K, fps 60/30/15/5, `deviceId` exact on
 * desktop / ideal on mobile / dropped on iOS Safari, echo cancellation and AGC (ideal on mobile), native noise
 * suppression only when RNNoise is off, and the relaxation ladder used after `NotFoundError`/`OverconstrainedError`.
 */
import type { PlatformInfo } from './types';

export const VIDEO_QUALITIES = ['qvga', 'vga', 'hd', 'fhd', '2k', '4k', '6k', '8k'] as const;
export type VideoQuality = (typeof VIDEO_QUALITIES)[number];
export const FPS_OPTIONS = [60, 30, 15, 5] as const;
export type VideoFps = (typeof FPS_OPTIONS)[number];

export const RESOLUTIONS: Readonly<Record<VideoQuality, { width: number; height: number }>> = {
  qvga: { width: 320, height: 240 },
  vga: { width: 640, height: 480 },
  hd: { width: 1280, height: 720 },
  fhd: { width: 1920, height: 1080 },
  '2k': { width: 2560, height: 1440 },
  '4k': { width: 3840, height: 2160 },
  '6k': { width: 5760, height: 3240 },
  '8k': { width: 7680, height: 4320 },
};

export interface VideoOptions {
  deviceId?: string | undefined;
  quality: VideoQuality;
  fps: VideoFps;
}
export interface AudioOptions {
  deviceId?: string | undefined;
  echoCancellation: boolean;
  autoGainControl: boolean;
  /** User wish for the browser's own suppression; ignored while RNNoise is active. */
  noiseSuppression: boolean;
  rnnoiseActive: boolean;
}

export const DEFAULT_VIDEO: VideoOptions = { quality: 'hd', fps: 30 };
export const DEFAULT_AUDIO: AudioOptions = { echoCancellation: true, autoGainControl: true, noiseSuppression: true, rnnoiseActive: false };

/** `deviceId` constraint for a platform, or `undefined` when it must be omitted (no id, iOS Safari). */
export function deviceIdConstraint(deviceId: string | undefined, platform: PlatformInfo): ConstrainDOMString | undefined {
  if (deviceId === undefined || deviceId === '' || platform.iosSafari) return undefined;
  return platform.mobile ? { ideal: deviceId } : { exact: deviceId };
}

export function buildVideoConstraints(o: VideoOptions, platform: PlatformInfo): MediaTrackConstraints {
  const { width, height } = RESOLUTIONS[o.quality];
  const c: MediaTrackConstraints = { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: o.fps } };
  const id = deviceIdConstraint(o.deviceId, platform);
  if (id !== undefined) c.deviceId = id;
  return c;
}

export function buildAudioConstraints(o: AudioOptions, platform: PlatformInfo): MediaTrackConstraints {
  const flag = (v: boolean): ConstrainBoolean => (platform.mobile ? { ideal: v } : v);
  const c: MediaTrackConstraints = {
    echoCancellation: flag(o.echoCancellation),
    autoGainControl: flag(o.autoGainControl),
    noiseSuppression: flag(o.rnnoiseActive ? false : o.noiseSuppression),
  };
  const id = deviceIdConstraint(o.deviceId, platform);
  if (id !== undefined) c.deviceId = id;
  return c;
}

/** One step of the relaxation ladder. `keepsDevice` tells whether the step still asks for the wanted device. */
export interface Rung {
  constraints: MediaTrackConstraints | true;
  keepsDevice: boolean;
}

function withoutDevice(c: MediaTrackConstraints): MediaTrackConstraints {
  const rest = { ...c };
  delete rest.deviceId;
  return rest;
}

/**
 * Ordered constraints to try for a camera: as requested; without fps; resolution as a pure hint capped at VGA
 * quality-wise; any device (keeping soft hints); finally `true`.
 */
export function videoLadder(o: VideoOptions, platform: PlatformInfo): Rung[] {
  const full = buildVideoConstraints(o, platform);
  const noFps = { ...full };
  delete noFps.frameRate;
  const hasDevice = full.deviceId !== undefined;
  const soft: MediaTrackConstraints = { width: { ideal: RESOLUTIONS.vga.width }, height: { ideal: RESOLUTIONS.vga.height } };
  const rungs: Rung[] = [{ constraints: full, keepsDevice: hasDevice }];
  rungs.push({ constraints: noFps, keepsDevice: hasDevice });
  rungs.push({ constraints: hasDevice ? { ...soft, deviceId: full.deviceId as ConstrainDOMString } : soft, keepsDevice: hasDevice });
  if (hasDevice) rungs.push({ constraints: withoutDevice(noFps), keepsDevice: false });
  rungs.push({ constraints: true, keepsDevice: false });
  return rungs;
}

/** Ordered constraints for a microphone: as requested; plain flags; `true`. */
export function audioLadder(o: AudioOptions, platform: PlatformInfo): Rung[] {
  const full = buildAudioConstraints(o, platform);
  const hasDevice = full.deviceId !== undefined;
  const rungs: Rung[] = [{ constraints: full, keepsDevice: hasDevice }];
  if (hasDevice) rungs.push({ constraints: { deviceId: full.deviceId as ConstrainDOMString }, keepsDevice: true });
  rungs.push({ constraints: true, keepsDevice: false });
  return rungs;
}

export type ScreenQuality = 'native' | 'max';

export interface ScreenOptions {
  quality: ScreenQuality;
  /** Ask for tab/system audio (the user may still decline it in the picker). */
  audio: boolean;
}

export function buildDisplayConstraints(o: ScreenOptions): DisplayMediaStreamOptions {
  const video: MediaTrackConstraints | true =
    o.quality === 'max' ? { width: { ideal: RESOLUTIONS['4k'].width }, height: { ideal: RESOLUTIONS['4k'].height }, frameRate: { ideal: 30 } } : true;
  return {
    video,
    // Voice processing would mangle music or a video played by the shared tab.
    audio: o.audio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
  };
}

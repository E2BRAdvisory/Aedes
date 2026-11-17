/**
 * Shared types of the local media core. Every browser API is reached through the narrow structural interfaces
 * below so that tests inject deterministic fakes (no real device, no real AudioContext).
 */

/** Transceiver roles (R4). `screen-audio` carries tab/system audio of a screen share. */
export type TransceiverRole = 'mic' | 'cam' | 'screen' | 'screen-audio';

/** Port through which every track swap is published; P4-T09 wires it to the mesh (`replaceTrack`). */
export type TrackChangePort = (role: TransceiverRole, track: MediaStreamTrack | null) => void;

export type DeviceKind = 'audioinput' | 'videoinput' | 'audiooutput';

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  getDisplayMedia?(constraints?: DisplayMediaStreamOptions): Promise<MediaStream>;
  enumerateDevices(): Promise<MediaDeviceInfo[]>;
  addEventListener(type: 'devicechange', listener: () => void): void;
  removeEventListener(type: 'devicechange', listener: () => void): void;
}

export interface PlatformInfo {
  mobile: boolean;
  /** iOS Safari ignores `deviceId` constraints (it only offers front/back via facingMode). */
  iosSafari: boolean;
}

export const DESKTOP_PLATFORM: PlatformInfo = { mobile: false, iosSafari: false };

/** Classify a navigator-like object; pure so tests can feed user-agent strings. */
export function detectPlatform(nav: { userAgent?: string; maxTouchPoints?: number; platform?: string } | undefined): PlatformInfo {
  const ua = nav?.userAgent ?? '';
  const iPadOs = (nav?.platform ?? '') === 'MacIntel' && (nav?.maxTouchPoints ?? 0) > 1;
  const ios = /iPhone|iPad|iPod/.test(ua) || iPadOs;
  const android = /Android/i.test(ua);
  const safari = /Safari\//.test(ua) || iPadOs;
  return { mobile: ios || android || /Mobile/i.test(ua), iosSafari: ios && safari };
}

/** Stable failure classes of an acquisition. `superseded` is not an error: a newer request won. */
export type MediaFailureCode =
  | 'denied'
  | 'not-found'
  | 'busy'
  | 'type'
  | 'security'
  | 'unsupported'
  | 'activation'
  | 'unknown';

export type AcquireResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: MediaFailureCode | 'superseded' };

/** `userActivation` of the navigator, when the browser has it. */
export interface UserActivationLike {
  readonly isActive: boolean;
}

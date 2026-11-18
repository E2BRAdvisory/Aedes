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

/**
 * Optional per-role processor of the camera track (virtual background, P5-T16). `LocalMedia` stays the owner of the raw
 * track (it is the only one that stops it) and publishes through the same `onTrackChange('cam', ...)` port (R4):
 *  - `holdsRaw()` (optional) is asked BEFORE a new raw track is published: when it is true the raw track is NOT put on the
 *    sender (an effect is configured and the real background must not be transmitted); the processor then owns the first
 *    publication: its first processed frame, or `publish(null)` when it fails (raw track published once, see below);
 *  - `attach(raw, publish)` is called right after (and after the raw publication when it was not held); `publish(out)` swaps the published track to the
 *    processed one (`replaceTrack`, no renegotiation) and `publish(null)` reverts to the raw track;
 *    Exception: when `holdsRaw()` was true the raw track is not republished, so the sender may still carry the previous
 *    processed track; that track is kept alive (frozen on its last frame) by the processor until the new first frame or a
 *    failure replaces it. It is stopped only after the swap, except in `setCamProcessor`, where the replaced processor's
 *    output is stopped at once (no video until the new processor delivers, never the raw background);
 *  - `detach()` is called when the raw track is stopped or replaced, or when the processor is removed; it must stop its own
 *    output track, and it is always called AFTER the raw track was re-published, so the sender never holds a stopped track.
 */
export interface CamProcessor {
  holdsRaw?(): boolean;
  attach(raw: MediaStreamTrack, publish: (track: MediaStreamTrack | null) => void): void;
  detach(): void;
}

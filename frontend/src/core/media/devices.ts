/**
 * Device enumeration, error classification, busy-device candidate order, `devicechange` watching and the
 * Bluetooth heuristic (01 section 5.10).
 */
import type { DeviceInfo, DeviceLists } from '../events/EventBus';
import type { MediaDevicesLike, MediaFailureCode, PlatformInfo } from './types';

/** Map a `getUserMedia`/`getDisplayMedia` rejection to a stable class (CLAUDE.md, WebRTC error conventions). */
export function classifyMediaError(error: unknown): { code: MediaFailureCode; constraint?: string } {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error).name) : '';
  const constraint =
    typeof error === 'object' && error !== null && 'constraint' in error && typeof (error).constraint === 'string'
      ? (error as { constraint: string }).constraint
      : undefined;
  const base = (code: MediaFailureCode): { code: MediaFailureCode; constraint?: string } => (constraint === undefined ? { code } : { code, constraint });
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return base('denied');
    case 'NotFoundError':
    case 'OverconstrainedError':
    case 'DevicesNotFoundError':
      return base('not-found');
    case 'NotReadableError':
    case 'AbortError':
    case 'TrackStartError':
      return base('busy');
    case 'TypeError':
      return base('type');
    case 'SecurityError':
      return base('security');
    default:
      return base('unknown');
  }
}

/** `default` and `communications` are aliases of another entry: never a fallback candidate. */
export function isDefaultAlias(deviceId: string): boolean {
  return deviceId === 'default' || deviceId === 'communications';
}

const BLUETOOTH = /bluetooth|airpods|hands-?free|\bbt\b|buds|wh-1000|jabra|bose/i;
/** Heuristic on the label: a Bluetooth headset microphone drops the whole headset to the low-quality call profile. */
export function isBluetoothLabel(label: string): boolean {
  return BLUETOOTH.test(label);
}

export function emptyDeviceLists(): DeviceLists {
  return { audioinput: [], videoinput: [], audiooutput: [] };
}

/** Group `enumerateDevices()` output. Labels are empty before the first permission grant: kept as ''. */
export function groupDevices(list: readonly MediaDeviceInfo[]): DeviceLists {
  const out = emptyDeviceLists();
  for (const d of list) {
    const info: DeviceInfo = { deviceId: d.deviceId, label: d.label, groupId: d.groupId };
    switch (d.kind) {
      case 'audioinput':
      case 'videoinput':
      case 'audiooutput':
        out[d.kind].push(info);
        break;
      default:
        break; // kinds of newer browsers are ignored
    }
  }
  return out;
}

/** True once at least one entry has a label: the permission was granted at some point. */
export function hasLabels(lists: DeviceLists): boolean {
  return [...lists.audioinput, ...lists.videoinput, ...lists.audiooutput].some((d) => d.label !== '');
}

/**
 * Devices to try, in order, for a kind: the wanted one first, then every other concrete device (aliases and
 * entries without id are skipped), ending with `undefined` = "let the browser choose".
 */
export function candidateOrder(devices: readonly DeviceInfo[], wantedId: string | undefined, tried: ReadonlySet<string> = new Set()): (string | undefined)[] {
  const wanted = wantedId !== undefined && isDefaultAlias(wantedId) ? undefined : wantedId;
  const order: (string | undefined)[] = [];
  const seen = new Set<string>(tried);
  if (wanted !== undefined && wanted !== '' && !seen.has(wanted)) {
    order.push(wanted);
    seen.add(wanted);
  }
  for (const d of devices) {
    if (d.deviceId === '' || isDefaultAlias(d.deviceId) || seen.has(d.deviceId)) continue;
    order.push(d.deviceId);
    seen.add(d.deviceId);
  }
  if (wanted === undefined || wanted === '') order.unshift(undefined);
  else order.push(undefined);
  return order;
}

/**
 * Debounce of `devicechange`. 01 section 5.10 says "1 s + 1.5 s mobile / 0.5 s desktop"; read literally: a 1 s base
 * plus an extra of 1.5 s on mobile and 0.5 s on desktop, i.e. 2.5 s / 1.5 s.
 */
export function deviceChangeDelayMs(platform: PlatformInfo): number {
  return 1000 + (platform.mobile ? 1500 : 500);
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const REAL_TIMERS: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

export interface DeviceWatcherOptions {
  mediaDevices: MediaDevicesLike;
  platform: PlatformInfo;
  timers?: Timers;
  /** Called with each fresh listing (initial `refresh()` and debounced `devicechange`). */
  onDevices(lists: DeviceLists): void;
}

/** Owns the `devicechange` listener and its debounce timer; `dispose()` removes both. */
export class DeviceWatcher {
  private readonly opts: DeviceWatcherOptions;
  private readonly timers: Timers;
  private timer: unknown = null;
  private disposedFlag = false;
  private isDisposed(): boolean {
    return this.disposedFlag;
  }
  private readonly listener = (): void => {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, deviceChangeDelayMs(this.opts.platform));
  };

  constructor(opts: DeviceWatcherOptions) {
    this.opts = opts;
    this.timers = opts.timers ?? REAL_TIMERS;
    opts.mediaDevices.addEventListener('devicechange', this.listener);
  }

  /** Enumerate now. Never rejects: an `enumerateDevices` failure yields `null`. */
  async refresh(): Promise<DeviceLists | null> {
    if (this.isDisposed()) return null;
    let lists: DeviceLists;
    try {
      lists = groupDevices(await this.opts.mediaDevices.enumerateDevices());
    } catch {
      return null;
    }
    if (this.isDisposed()) return null;
    this.opts.onDevices(lists);
    return lists;
  }

  dispose(): void {
    this.disposedFlag = true;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.opts.mediaDevices.removeEventListener('devicechange', this.listener);
  }
}

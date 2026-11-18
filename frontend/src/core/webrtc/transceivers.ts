/**
 * Transceiver roles of a pair (02 section 8.6, R4): the four m-lines `mic`, `cam`, `screen`, `screen-audio` are created
 * once per generation by the initiator, all `sendrecv`, and are tracked by `mid` (never by index). Pure helpers and
 * the DataChannel descriptors live here; the negotiation lives in `PeerSession.ts`.
 */
import type { TransceiverRole } from '../media/types';

export type { TransceiverRole };

/** Fixed creation order of the pre-created transceivers. */
export const ROLE_ORDER: readonly TransceiverRole[] = ['mic', 'cam', 'screen', 'screen-audio'];

export const ROLE_KIND: Readonly<Record<TransceiverRole, 'audio' | 'video'>> = {
  mic: 'audio',
  cam: 'video',
  screen: 'video',
  'screen-audio': 'audio',
};

/** Stream a remote role is rendered in: the screen audio travels with the screen video. */
export const ROLE_STREAM: Readonly<Record<TransceiverRole, 'mic' | 'cam' | 'screen'>> = {
  mic: 'mic',
  cam: 'cam',
  screen: 'screen',
  'screen-audio': 'screen',
};

/** Negotiated DataChannels (02 section 7.1): same ids on both sides, so there is no `ondatachannel` race. */
export const DATA_CHANNELS = {
  collab: { label: 'reliable-collab', id: 0, protocol: 'aedes.collab.v1' },
  file: { label: 'file-transfer', id: 1, protocol: 'aedes.file.v1' },
} as const;
export type ChannelKind = keyof typeof DATA_CHANNELS;

/** Limits of the role map (02 section 5.7: at most 16 entries, mid up to 32 chars). */
export const ROLE_MAP_MAX_ENTRIES = 16;
export const MID_MAX_LENGTH = 32;

export function isTransceiverRole(value: unknown): value is TransceiverRole {
  return typeof value === 'string' && (ROLE_ORDER as readonly string[]).includes(value);
}

/**
 * Validates a `{mid -> role}` map received from the wire. Returns `null` when it is malformed (too many entries,
 * unknown role, a role used twice, empty or oversized mid). A `Map` is returned so that keys such as `__proto__`
 * are plain data.
 */
export function parseRoleMap(raw: unknown): ReadonlyMap<string, TransceiverRole> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > ROLE_MAP_MAX_ENTRIES) return null;
  const map = new Map<string, TransceiverRole>();
  const seen = new Set<TransceiverRole>();
  for (const [mid, role] of entries) {
    if (mid === '' || mid.length > MID_MAX_LENGTH || !isTransceiverRole(role) || seen.has(role)) return null;
    seen.add(role);
    map.set(mid, role);
  }
  return map;
}

/** Minimal view of an `RTCRtpTransceiver` that this module needs. */
export interface RoleTransceiver {
  readonly mid: string | null;
}

/** role <-> transceiver table of one generation. `mid` is read lazily: it is assigned by `setLocalDescription`. */
export class TransceiverTable<T extends RoleTransceiver> {
  private readonly byRole = new Map<TransceiverRole, T>();

  set(role: TransceiverRole, transceiver: T): void {
    this.byRole.set(role, transceiver);
  }
  get(role: TransceiverRole): T | undefined {
    return this.byRole.get(role);
  }
  roleOf(transceiver: T): TransceiverRole | undefined {
    for (const [role, t] of this.byRole) if (t === transceiver) return role;
    return undefined;
  }
  get size(): number {
    return this.byRole.size;
  }
  roles(): TransceiverRole[] {
    return ROLE_ORDER.filter((r) => this.byRole.has(r));
  }
  /** `{mid -> role}` of the transceivers that already have a mid (all four after the first local description). */
  toWireMap(): Record<string, TransceiverRole> {
    const out: Record<string, TransceiverRole> = {};
    for (const role of ROLE_ORDER) {
      const mid = this.byRole.get(role)?.mid;
      if (typeof mid === 'string' && mid !== '') Object.defineProperty(out, mid, { value: role, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  clear(): void {
    this.byRole.clear();
  }
}

/** True when `track` can travel on `role` (an audio track on a video role would make `replaceTrack` throw). */
export function trackFitsRole(role: TransceiverRole, track: { readonly kind: string }): boolean {
  return track.kind === ROLE_KIND[role];
}

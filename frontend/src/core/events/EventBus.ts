/**
 * Typed pub/sub between the plain-TypeScript engine (src/core) and the Zustand stores (01 section 5.1).
 * Core modules `emit`; `store/bindings.ts` is the only subscriber that translates events into slice actions.
 *
 * Rules enforced here:
 *  - `on`/`once` return an idempotent unsubscribe function; `clear()` drops everything (teardown, tests);
 *  - a throwing listener never prevents the remaining listeners from running (errors go to `onListenerError`);
 *  - a listener removed while an emit is in flight is not called afterwards, one added meanwhile waits for the next emit;
 *  - the same function registered twice is called twice (each registration has its own unsubscribe).
 */
import type {
  ConnState,
  DCChatDelete,
  DCChatEdit,
  DCChatMsg,
  DCChatReaction,
  S2CMessageType,
  ServerToClient,
  SpeechBody,
} from '../signaling/protocol.gen';
import type { PeerStats } from '../webrtc/StatsMonitor';

// ---------------------------------------------------------------------------------------------------------------
// Event map
// ---------------------------------------------------------------------------------------------------------------

/** Role of a media stream of a peer; the transceiver `mid` is resolved to a role inside core (never by index). */
export type MediaRole = 'mic' | 'cam' | 'screen';
export type SignalingState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';
export type IcePath = 'direct' | 'relayed' | 'unknown';
export type PeerIceState = 'new' | 'checking' | 'connected' | 'completed' | 'disconnected' | 'failed' | 'closed';
export type PermissionKind = 'audio' | 'video' | 'screen';
export type PermissionState = 'unknown' | 'prompt' | 'granted' | 'denied' | 'unavailable';
export type RecordingState = 'idle' | 'recording' | 'paused' | 'stopping';
export type TransferDirection = 'send' | 'receive';
export type TransferState = 'pending' | 'active' | 'done' | 'aborted' | 'failed';
export type RoomExitReason = 'user' | 'navigate' | 'kicked' | 'ended' | 'error';

export interface DeviceInfo {
  deviceId: string;
  label: string;
  groupId: string;
}
export interface DeviceLists {
  audioinput: DeviceInfo[];
  videoinput: DeviceInfo[];
  audiooutput: DeviceInfo[];
}
/** Provider as exposed by `GET /api/v1/ai/providers` (never carries a key, only `hasServerKey`). */
export interface AIProviderInfo {
  id: string;
  name: string;
  defaultModel: string;
  models: string[];
  hasServerKey: boolean;
  /** `chat`, `translate`, ... (absent on the older push of `ai.providers`). */
  capabilities?: string[];
}

/**
 * Every server frame that the signaling client accepts, keyed by its wire `type` and carrying the whole narrowed
 * envelope (`senderId` is server-set and needed by several handlers). `ack` is consumed by the request/ack layer.
 * `Msg.payload` is always present: the inbound validator normalises an absent payload to `{}`.
 */
export type ServerEvents = {
  [K in Exclude<S2CMessageType, 'ack'>]: Extract<ServerToClient, { type: K }>;
};

/**
 * Events that do not come from a server frame. Names never collide with a wire type (enforced by a type test).
 * Payloads coming from a DataChannel carry `peerId` derived from the channel, never from the message body.
 */
export interface LocalEvents {
  'signaling.state': { state: SignalingState; attempt?: number };
  /** The local user left (or was thrown out of) the room: stores drop all room-scoped state. */
  'room.exit': { reason: RoomExitReason };
  'clavis.state': { enabled: boolean; fingerprint: string | null };

  /** `failed: true` = the pair gave up (tile "connection failed", retry offered); any later `ice` other than `failed` clears it. */
  'peer.connection': { peerId: string; ice?: PeerIceState; signaling?: ConnState; failed?: boolean };
  'peer.path': { peerId: string; path: IcePath; rttMs?: number; bitrateKbps?: number };
  /**
   * P4-T11: `qualityLimitationReason` of the outbound video, from the always-on 2 s sampler, emitted only on change.
   * Hook for `MeshController` (01 section 6.5 bitrate step-down): `bus.on('peer.limitation', …)`. No store binding.
   */
  'peer.limitation': { peerId: string; limitation: 'none' | 'cpu' | 'bandwidth' | 'other' };
  /** P4-T11: full `getStats()` sample (only while the network panel is visible). */
  'peer.stats': { peerId: string; stats: PeerStats };
  'peer.stream': { peerId: string; role: MediaRole; stream: MediaStream | null };
  'peer.speaking': { peerId: string; speaking: boolean; level: number };

  'media.devices': { devices: DeviceLists };
  'media.selected': { mic?: string | null; cam?: string | null; speaker?: string | null };
  /** `enabled` = on the air; `wanted` (mic only) = what the user asked for. They differ only under push-to-talk. */
  'media.local': { role: MediaRole; stream: MediaStream | null; enabled: boolean; wanted?: boolean };
  'media.permission': { kind: PermissionKind; state: PermissionState };
  'media.recording': { state: RecordingState; startedAt?: number; mime?: string };
  'media.ptt': { pressed: boolean };
  'media.effect': { effect: 'vbg' | 'noise'; value: string; imageId?: string | null };
  /**
   * A user-visible outcome of local media handling (acquisition failure, busy-device fallback, lost device,
   * Bluetooth warning, autoplay block). `code` is a client-only `media.*` code: the UI text is the `toasts` entry
   * `notice.<code>` (e.g. `notice.media.denied`, not the server `error.*` registry); `message` is the English fallback. Core never imports i18n.
   */
  'media.notice': { level: 'info' | 'warn' | 'error'; code: string; source: 'audio' | 'video' | 'screen' | 'speaker'; message: string; deviceId?: string };

  'dc.chat.msg': { peerId: string; msg: DCChatMsg; encrypted: boolean };
  'dc.chat.edit': { peerId: string; edit: DCChatEdit };
  'dc.chat.delete': { peerId: string; del: DCChatDelete };
  'dc.chat.reaction': { peerId: string; reaction: DCChatReaction };
  'dc.speech': { peerId: string; speech: SpeechBody };
  /** A message sent by the local user (already on the wire or queued); `to` is set for a private message. */
  'chat.sent': { msg: DCChatMsg; to?: string };
  /** P5-T01: a message of the local user that no path (DataChannel or relay) accepted. */
  'chat.failed': { msgId: string };
  /** P5-T02: the local user edited / deleted one of their own messages, or added / removed a reaction (applied to the store with the local peer id). */
  'chat.edited': { msgId: string; text: string };
  'chat.removed': { msgId: string };
  'chat.reacted': { msgId: string; emoji: string; op: 'add' | 'remove' };

  'transfer.progress': {
    transferId: string;
    peerId: string;
    direction: TransferDirection;
    name: string;
    size: number;
    bytes: number;
    state: TransferState;
  };

  'ai.providers': { providers: AIProviderInfo[] };
}

export type CoreEvents = ServerEvents & LocalEvents;
export type CoreEventName = keyof CoreEvents;

// ---------------------------------------------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------------------------------------------

type Handler<P> = (payload: P) => void;
interface Entry {
  readonly fn: (payload: never) => void;
}

export interface EventBusOptions {
  /** Called with the error thrown by a listener; defaults to `console.error`. Must not throw. */
  onListenerError?: (type: string, error: unknown) => void;
}

export class EventBus<E extends object = CoreEvents> {
  private readonly listeners = new Map<keyof E, Set<Entry>>();
  private readonly onListenerError: (type: string, error: unknown) => void;

  constructor(options: EventBusOptions = {}) {
    this.onListenerError =
      options.onListenerError ??
      ((type, error) => {
        console.error(`[EventBus] listener for "${type}" threw`, error);
      });
  }

  on<K extends keyof E>(type: K, fn: Handler<E[K]>): () => void {
    const entry: Entry = { fn };
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(entry);
    return () => {
      const current = this.listeners.get(type);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) this.listeners.delete(type);
    };
  }

  once<K extends keyof E>(type: K, fn: Handler<E[K]>): () => void {
    let done = false;
    const off = this.on(type, (payload) => {
      if (done) return;
      done = true;
      off();
      fn(payload);
    });
    return off;
  }

  emit<K extends keyof E>(type: K, payload: E[K]): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (!set.has(entry)) continue; // removed by an earlier listener of this same emit
      try {
        (entry.fn as (p: E[K]) => void)(payload);
      } catch (error) {
        try {
          this.onListenerError(String(type), error);
        } catch {
          /* the error reporter must not break the remaining listeners */
        }
      }
    }
  }

  listenerCount(type?: keyof E): number {
    if (type !== undefined) return this.listeners.get(type)?.size ?? 0;
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }

  /** Drops every listener (teardown). */
  clear(): void {
    this.listeners.clear();
  }
}

export function createEventBus(options?: EventBusOptions): EventBus {
  return new EventBus(options);
}

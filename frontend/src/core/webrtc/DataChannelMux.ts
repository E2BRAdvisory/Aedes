/**
 * DataChannelMux: the two negotiated DataChannels of every peer pair (02 section 7).
 *
 * Pure TypeScript (no React). One `attach(peerId, session)` per `PeerSession`; the mux listens to the session's
 * `channel` / `channel.closed` events, owns the listeners of the channels it is given and releases them all when the
 * generation goes away, the peer is detached or the mux is disposed.
 *
 * Inbound (every frame is untrusted):
 *  - the sender is ALWAYS the peer that owns the channel (02 section 7.1, fix 15): handlers get `(peerId, message)` and
 *    the message is rebuilt from the declared members only, so a forged `from`/`name`/`avatar` never reaches a consumer;
 *  - channel 0 text frames are JSON `{t, ...}` (<= 64 KiB), binary frames are Yjs frames (marker 0xA1, 7.2.3);
 *  - channel 1 binary frames go to the file-transfer consumer untouched (framing is P5's, 7.4);
 *  - a malformed frame is dropped and counted; more than 200 per minute closes the channel and asks the session for
 *    a `webrtc.restart` (7.1); an unknown `t` is dropped silently (additive evolution) and does not count;
 *  - `frag` frames are reassembled under hard caps (count in flight, bytes, 30 s timeout) and the result passes through
 *    the same validators as any other frame.
 *
 * Outbound: JSON larger than the effective frame is fragmented (7.2.1); what cannot be sent is rejected with a
 * `MuxError`, never truncated. Sends queue behind `bufferedAmountLowThreshold` (event driven, no polling) with a bounded
 * queue. Private messages go to the recipient only (`send`); `broadcast` refuses `chat.msg {private:true}`.
 */
import {
  DCCancelReceiver,
  DCChannelCollabID,
  DCChannelFileID,
  DCCancelSender,
  DCChunkMaxBytes,
  DCChunkMinBytes,
  DCFileBufferedLowThreshold,
  DCFileDefaultFrameBytes,
  DCFileHighWaterBytes,
  DCFileStallTimeoutSec,
  DCFileCancelReasonMaxLen,
  DCFragCountMax,
  DCFragReassembledMaxBytes,
  DCFragTimeoutSec,
  DCFrameMaxBytes,
  DCMicVolumeMax,
  DCSHA256HexLen,
  DCYjsDocIDMaxLen,
  DCYjsDocIDMinLen,
  DCYjsKindAwareness,
  DCYjsKindSync,
  DCYjsKindUpdate,
  DCYjsMarker,
  DCYjsUpdateMaxBytes,
  ChatEmojiMaxLen,
  ChatTextMaxLen,
  JSONDepthMax,
  SpeechTextMaxLen,
  type CollabMsg,
} from '../signaling/protocol.gen';
import { isRecord, isUuidV7, utf8Length } from '../signaling/payloads';
import { normalizeFileName, normalizeText } from '../signaling/normalize';
import { isSafeHttpsUrl } from '../signaling/safeUrl';
import { REAL_CLOCK, type DataChannelLike, type PeerSessionEvents, type SessionClock } from './PeerSession';

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

/** [02] 7.1: a peer sending more than this many malformed messages per window gets its channel closed. */
export const MALFORMED_LIMIT = 200;
/** [02] 7.1: the window of `MALFORMED_LIMIT` ("per minute"). */
export const MALFORMED_WINDOW_MS = 60_000;
/** [05] P4-T10: the collab channel not open for longer than this triggers the `chat.relay`/`caption.relay` fallback. */
export const FALLBACK_AFTER_MS = 3_000;
/** [02] 7.1: `undefined`/`0` maxMessageSize counts as 65 536. */
export const DEFAULT_MAX_MESSAGE_SIZE = 65_536;
/** [02] 7.2.1: incomplete reassembly dropped after 30 s. */
export const FRAG_TIMEOUT_MS = DCFragTimeoutSec * 1000;
/** Choice (stricter than [02], which is silent): reassemblies in flight per peer. */
export const MAX_REASSEMBLIES_PER_PEER = 8;
/** Choice: bytes buffered by all the reassemblies of one peer (two full logical messages). */
export const MAX_REASSEMBLY_BYTES_PER_PEER = 2 * DCFragReassembledMaxBytes;
/** Choice: completed `fid`s remembered to ignore late duplicates of a delivered message. */
export const COMPLETED_FID_MEMORY = 32;
/** Choice: frames waiting behind a Blob conversion (Firefox) before the extra ones are dropped as malformed. */
export const MAX_BLOB_BACKLOG = 256;
/** [02] 7.4.4 low threshold, reused for channel 0 (`bufferedAmountLowThreshold`). */
export const BUFFERED_LOW_BYTES = DCFileBufferedLowThreshold;
/** [02] 7.4.4 high water mark: above it sends wait for `bufferedamountlow`. */
export const BUFFERED_HIGH_BYTES = DCFileHighWaterBytes;
/** Choice: bytes (and items) waiting in the outbound queue of one channel; beyond it `send` rejects `queue_full`. */
export const MAX_QUEUED_BYTES = 16 << 20;
export const MAX_QUEUED_ITEMS = 1024;
/** [02] 7.4.4: no progress for this long while waiting on the buffer rejects the queue with `stalled`. */
export const STALL_TIMEOUT_MS = DCFileStallTimeoutSec * 1000;
/** Smallest effective frame we are willing to fragment into (the `frag` envelope costs ~100 bytes). */
export const MIN_FRAME_BYTES = 512;
/** Default of `features.fileTransfer.maxBytes` for `file.offer.size` (backend `FileBytesMaxDefault`, 2 GiB). */
export const DEFAULT_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
/** Header of a Yjs frame: marker, kind, docId length (7.2.3). */
const YJS_HEADER = 3;

export type ChannelRole = 'collab' | 'file';
export type MuxErrorCode = 'unknown_peer' | 'not_open' | 'too_large' | 'unsendable' | 'private_broadcast' | 'queue_full' | 'stalled' | 'closed' | 'send_failed' | 'invalid';

/** The one error type `send*` rejects with. `code` is stable; `message` is for logs only. */
export class MuxError extends Error {
  constructor(
    readonly code: MuxErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MuxError';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------------------------

/** What the mux needs of a `PeerSession` (structural, so tests and the real class both fit). */
export interface MuxSession {
  on<K extends 'channel' | 'channel.closed'>(type: K, fn: (payload: PeerSessionEvents[K]) => void): () => void;
  readonly maxMessageSize: number | null;
  /** Used for the `webrtc.restart` after a malformed flood (a counted rebuild: the session gives the pair up past its quota). */
  rebuildAfterAbuse(): 'rebuilt' | 'failed' | 'ignored';
}

export type CollabType = Exclude<CollabMsg['t'], 'frag'>;
export type CollabMessage<T extends CollabType = CollabType> = Extract<CollabMsg, { t: T }>;
export type YjsKind = 'sync' | 'update' | 'awareness';
export interface YjsFrame {
  kind: YjsKind;
  docId: string;
  /** The y-protocols message, unchanged. */
  data: Uint8Array;
}

export type MuxEvent =
  | { type: 'open'; peerId: string; channel: ChannelRole }
  | { type: 'close'; peerId: string; channel: ChannelRole }
  /** `active: true` = the collab channel has not been open for 3 s: send chat/captions via signaling. */
  | { type: 'fallback'; peerId: string; active: boolean }
  | { type: 'flood'; peerId: string };

export interface MuxLogger {
  warn(message: string, ...args: unknown[]): void;
}

export interface DataChannelMuxOptions {
  clock?: SessionClock;
  logger?: MuxLogger;
  /** `features.fileTransfer.maxBytes` for validating `file.offer.size`. */
  fileMaxBytes?: number;
}

type Handler<A extends unknown[]> = (...args: A) => void;

// ---------------------------------------------------------------------------------------------------------------
// Validators (the TypeScript twin of backend/internal/protocol/dc.go; the TS contract has no validators of its own)
// ---------------------------------------------------------------------------------------------------------------

/** A predicate; `norm` (text fields) turns the accepted string into the normalised value delivered to consumers. */
type Field = ((v: unknown) => boolean) & { norm?: (s: string) => string | null };
interface Spec {
  req: Record<string, Field>;
  opt?: Record<string, Field>;
  /** Cross-field rule on the picked object. */
  check?: (m: Record<string, unknown>) => boolean;
}

const normalized = (norm: (s: string) => string | null): Field => Object.assign((v: unknown): boolean => typeof v === 'string' && norm(v) !== null, { norm });
const text = (min: number, max: number, multiline: boolean): Field => normalized((s) => normalizeText(s, { min, max, multiline }));
const intIn =
  (min: number, max: number): Field =>
  (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isBool: Field = (v) => typeof v === 'boolean';
const oneOfF =
  (...values: string[]): Field =>
  (v) =>
    typeof v === 'string' && values.includes(v);
const uuid: Field = (v) => isUuidV7(v);
const transferId: Field = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const bcp47: Field = (v) => typeof v === 'string' && v.length <= 35 && /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(v);
const fileName: Field = normalized(normalizeFileName);
const mime: Field = (v) => typeof v === 'string' && utf8Length(v) <= 127 && /^[ -~]*$/.test(v);

function specs(fileMaxBytes: number): Record<CollabType, Spec> {
  return {
    'chat.msg': {
      req: {
        msgId: uuid,
        text: text(1, ChatTextMaxLen, true),
        kind: oneOfF('text', 'gif', 'file_ref', 'ai'),
        private: isBool,
        sentAt: intIn(0, MAX_SAFE),
      },
      opt: { replyTo: uuid, gifUrl: (v) => typeof v === 'string' && v.length <= 2048 && isSafeHttpsUrl(v) },
      check: (m) => (m['kind'] === 'gif' ? typeof m['gifUrl'] === 'string' : m['gifUrl'] === undefined),
    },
    'chat.reaction': { req: { msgId: uuid, emoji: text(1, ChatEmojiMaxLen, false), op: oneOfF('add', 'remove') } },
    'chat.edit': { req: { msgId: uuid, text: text(1, ChatTextMaxLen, true) } },
    'chat.delete': { req: { msgId: uuid } },
    speech: { req: { text: text(1, SpeechTextMaxLen, true), final: isBool, at: intIn(0, MAX_SAFE) }, opt: { lang: bcp47 } },
    'mic.volume': { req: { v: intIn(0, DCMicVolumeMax) } },
    'editor.open': { req: {} },
    'editor.lock': { req: { locked: isBool } },
    'file.offer': {
      req: { transferId, name: fileName, size: intIn(1, fileMaxBytes), mime, chunkBytes: intIn(DCChunkMinBytes, DCChunkMaxBytes), sha256: isBool, private: isBool },
    },
    'file.accept': { req: { transferId }, opt: { resumeFrom: intIn(0, MAX_SAFE) } },
    'file.reject': { req: { transferId, reason: oneOfF('declined', 'too_large', 'busy') } },
    'file.progress': { req: { transferId, receivedBytes: intIn(0, MAX_SAFE) } },
    'file.done': {
      req: { transferId, totalBytes: intIn(1, MAX_SAFE), chunks: intIn(1, 2 ** 32) },
      opt: { sha256: (v) => typeof v === 'string' && v.length === DCSHA256HexLen && /^[0-9a-f]+$/.test(v) },
    },
    'file.ack': { req: { transferId, ok: isBool }, opt: { sha256Match: isBool } },
    'file.cancel': { req: { transferId, by: oneOfF(DCCancelSender, DCCancelReceiver) }, opt: { reason: text(0, DCFileCancelReasonMaxLen, false) } },
  };
}

/** Types that are valid on the wire and deliberately ignored: reserved by [02] 7.2.1. */
const IGNORED_TYPES: ReadonlySet<string> = new Set(['wb.delta']);

type Verdict = { ok: true; message: CollabMessage } | { ok: false; malformed: boolean };

function pick(table: Record<CollabType, Spec>, raw: Record<string, unknown>): Verdict {
  const { t } = raw;
  if (typeof t !== 'string') return { ok: false, malformed: true };
  if (IGNORED_TYPES.has(t) || t === 'frag' || !Object.prototype.hasOwnProperty.call(table, t)) return { ok: false, malformed: false };
  const spec = table[t as CollabType];
  const out: Record<string, unknown> = { t };
  for (const [k, f] of Object.entries(spec.req)) {
    if (!Object.prototype.hasOwnProperty.call(raw, k) || !f(raw[k])) return { ok: false, malformed: true };
    out[k] = f.norm !== undefined && typeof raw[k] === 'string' ? f.norm(raw[k]) : raw[k];
  }
  for (const [k, f] of Object.entries(spec.opt ?? {})) {
    const v = Object.prototype.hasOwnProperty.call(raw, k) ? raw[k] : undefined;
    if (v === undefined) continue;
    if (!f(v)) return { ok: false, malformed: true };
    out[k] = f.norm !== undefined && typeof v === 'string' ? f.norm(v) : v;
  }
  if (spec.check !== undefined && !spec.check(out)) return { ok: false, malformed: true };
  return { ok: true, message: out as unknown as CollabMessage };
}

/** Nesting depth of a JSON text, scanned without parsing (so a hostile document never reaches the recursive parser). */
function jsonDepthExceeds(s: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > max) return true;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------
// Wire helpers (exported for tests and for the file-transfer layer)
// ---------------------------------------------------------------------------------------------------------------

/** Effective message size limit of a transport ([02] 7.1): `null`/`undefined`/0/NaN -> 65 536, `Infinity` -> unlimited. */
export function effectiveMaxMessageSize(maxMessageSize: number | null | undefined): number {
  if (maxMessageSize === Infinity) return Infinity;
  if (typeof maxMessageSize !== 'number' || !Number.isFinite(maxMessageSize) || maxMessageSize <= 0) return DEFAULT_MAX_MESSAGE_SIZE;
  return Math.floor(maxMessageSize);
}

const YJS_KIND_BYTE: Record<YjsKind, number> = { sync: DCYjsKindSync, update: DCYjsKindUpdate, awareness: DCYjsKindAwareness };
const YJS_BYTE_KIND = new Map<number, YjsKind>([
  [DCYjsKindSync, 'sync'],
  [DCYjsKindUpdate, 'update'],
  [DCYjsKindAwareness, 'awareness'],
]);

/** Builds a Yjs frame (7.2.3). Throws `MuxError('invalid' | 'too_large')`. */
export function encodeYjsFrame(kind: YjsKind, docId: string, data: Uint8Array): Uint8Array {
  if (docId.length < DCYjsDocIDMinLen || docId.length > DCYjsDocIDMaxLen || !/^[!-~]+$/.test(docId)) throw new MuxError('invalid', 'docId');
  if (data.byteLength > DCYjsUpdateMaxBytes) throw new MuxError('too_large', 'yjs update');
  const out = new Uint8Array(YJS_HEADER + docId.length + data.byteLength);
  out[0] = DCYjsMarker;
  out[1] = YJS_KIND_BYTE[kind];
  out[2] = docId.length;
  for (let i = 0; i < docId.length; i++) out[YJS_HEADER + i] = docId.charCodeAt(i);
  out.set(data, YJS_HEADER + docId.length);
  return out;
}

/** Parses a Yjs frame; `null` when it is not one. */
export function decodeYjsFrame(buf: ArrayBuffer): YjsFrame | null {
  const b = new Uint8Array(buf);
  if (b.length < YJS_HEADER || b[0] !== DCYjsMarker) return null;
  const kind = YJS_BYTE_KIND.get(b[1] ?? -1);
  const len = b[2] ?? 0;
  if (kind === undefined || len < DCYjsDocIDMinLen || len > DCYjsDocIDMaxLen || b.length < YJS_HEADER + len) return null;
  if (b.length - YJS_HEADER - len > DCYjsUpdateMaxBytes) return null;
  let docId = '';
  for (let i = 0; i < len; i++) {
    const c = b[YJS_HEADER + i] ?? 0;
    if (c < 0x21 || c > 0x7e) return null;
    docId += String.fromCharCode(c);
  }
  return { kind, docId, data: b.slice(YJS_HEADER + len) };
}

function uuidV7(clock: SessionClock): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const ms = BigInt(Math.max(0, Math.floor(clock.now())));
  for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Splits `json` into `frag` frames each at most `frameMax` UTF-8 bytes ([02] 7.2.1). Slices never cut a surrogate pair.
 * Throws `MuxError('too_large')` above 4 MiB or 1024 fragments, `MuxError('unsendable')` when `frameMax` is too small.
 */
export function fragmentJson(json: string, frameMax: number, fid: string): string[] {
  const total = utf8Length(json);
  if (total > DCFragReassembledMaxBytes) throw new MuxError('too_large', 'message above the reassembly limit');
  if (frameMax < MIN_FRAME_BYTES) throw new MuxError('unsendable', 'maxMessageSize too small');
  // measured worst case envelope (i and n at their largest), not a literal: `{"t":"frag","fid":…,"i":1023,"n":1024,"d":""}`
  const budget = frameMax - utf8Length(JSON.stringify({ t: 'frag', fid, i: DCFragCountMax - 1, n: DCFragCountMax, d: '' }));
  const slices: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (let i = 0; i < json.length; i++) {
    let ch = json[i] as string;
    const c = ch.charCodeAt(0);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < json.length) {
      const d = json.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) ch += json.charAt(++i);
    }
    const cost = utf8Length(JSON.stringify(ch)) - 2; // escaped size inside the string literal
    if (curBytes + cost > budget) {
      slices.push(cur);
      cur = '';
      curBytes = 0;
    }
    cur += ch;
    curBytes += cost;
  }
  if (cur !== '' || slices.length === 0) slices.push(cur);
  if (slices.length > DCFragCountMax) throw new MuxError('too_large', 'too many fragments');
  return slices.map((d, i) => JSON.stringify({ t: 'frag', fid, i, n: slices.length, d }));
}

// ---------------------------------------------------------------------------------------------------------------
// The mux
// ---------------------------------------------------------------------------------------------------------------

interface Reassembly {
  n: number;
  parts: (string | undefined)[];
  received: number;
  bytes: number;
  timer: unknown;
}

interface Queued {
  data: string | ArrayBuffer | Uint8Array;
  bytes: number;
  resolve: () => void;
  reject: (e: MuxError) => void;
}

interface ChannelState {
  readonly role: ChannelRole;
  readonly gen: number;
  readonly channel: DataChannelLike;
  readonly peer: PeerState;
  open: boolean;
  disposed: boolean;
  queue: Queued[];
  queuedBytes: number;
  stallTimer: unknown;
  /** Inbound frames waiting behind a Blob conversion (Firefox). */
  backlog: unknown[];
  converting: boolean;
  reassemblies: Map<string, Reassembly>;
  reassemblyBytes: number;
  completed: string[];
  /** P5-T04: `whenDrained` waiters, settled by `pump` (buffer at or below the low threshold) or rejected when the channel ends. */
  drainWaiters: { resolve: () => void; reject: (e: MuxError) => void }[];
  remove: () => void;
}

interface PeerState {
  readonly id: string;
  readonly session: MuxSession;
  channels: Partial<Record<ChannelRole, ChannelState>>;
  malformed: number[];
  fallbackTimer: unknown;
  fallbackActive: boolean;
  offs: (() => void)[];
}

export class DataChannelMux {
  private readonly clock: SessionClock;
  private readonly logger: MuxLogger | undefined;
  private readonly table: Record<CollabType, Spec>;
  private readonly peers = new Map<string, PeerState>();
  private readonly msgHandlers = new Map<string, Set<Handler<[string, CollabMessage]>>>();
  private readonly yjsHandlers = new Set<Handler<[string, YjsFrame]>>();
  private readonly fileHandlers = new Set<Handler<[string, ArrayBuffer]>>();
  private readonly eventHandlers = new Set<Handler<[MuxEvent]>>();
  private disposed = false;

  constructor(options: DataChannelMuxOptions = {}) {
    this.clock = options.clock ?? REAL_CLOCK;
    this.logger = options.logger;
    this.table = specs(options.fileMaxBytes ?? DEFAULT_FILE_MAX_BYTES);
  }

  // ---- consumers --------------------------------------------------------------------------------------------

  /** Subscribes to one `t` of channel 0. The handler gets the channel owner and the sanitised message. */
  on<T extends CollabType>(t: T, fn: (peerId: string, message: CollabMessage<T>) => void): () => void {
    let set = this.msgHandlers.get(t);
    if (set === undefined) this.msgHandlers.set(t, (set = new Set()));
    const h = fn as Handler<[string, CollabMessage]>;
    set.add(h);
    return () => void set.delete(h);
  }
  onYjs(fn: (peerId: string, frame: YjsFrame) => void): () => void {
    this.yjsHandlers.add(fn);
    return () => void this.yjsHandlers.delete(fn);
  }
  /** Binary frames of channel 1, unparsed (7.4 is the file-transfer layer's). */
  onFileFrame(fn: (peerId: string, frame: ArrayBuffer) => void): () => void {
    this.fileHandlers.add(fn);
    return () => void this.fileHandlers.delete(fn);
  }
  /** `open`/`close` per peer and channel, `fallback` (collab channel not open for 3 s) and `flood`. */
  onEvent(fn: (event: MuxEvent) => void): () => void {
    this.eventHandlers.add(fn);
    return () => void this.eventHandlers.delete(fn);
  }

  // ---- state ------------------------------------------------------------------------------------------------

  /** Effective `maxMessageSize` of the peer's connection (7.1: `0`/unknown = 64 KiB), capped at 64 KiB: the frame budget of the Yjs layer. */
  maxFrameBytes(peerId: string): number {
    return Math.min(DEFAULT_MAX_MESSAGE_SIZE, effectiveMaxMessageSize(this.peers.get(peerId)?.session.maxMessageSize));
  }

  isOpen(peerId: string, role: ChannelRole = 'collab'): boolean {
    return this.peers.get(peerId)?.channels[role]?.open === true;
  }
  /** True while the chat/caption signaling relay must be used for this peer. */
  fallbackActive(peerId: string): boolean {
    return this.peers.get(peerId)?.fallbackActive === true;
  }
  openPeers(): string[] {
    return [...this.peers.values()].filter((p) => p.channels.collab?.open === true).map((p) => p.id);
  }
  bufferedAmount(peerId: string, role: ChannelRole = 'file'): number {
    const st = this.peers.get(peerId)?.channels[role];
    return (st?.channel.bufferedAmount ?? 0) + (st?.queuedBytes ?? 0);
  }

  // ---- attach / detach --------------------------------------------------------------------------------------

  /** Starts serving a session. Re-attaching a peer detaches the previous session first. */
  attach(peerId: string, session: MuxSession): () => void {
    if (this.disposed) return () => undefined;
    this.detach(peerId);
    const peer: PeerState = { id: peerId, session, channels: {}, malformed: [], fallbackTimer: undefined, fallbackActive: false, offs: [] };
    this.peers.set(peerId, peer);
    peer.offs.push(
      session.on('channel', ({ gen, kind, channel }) => { this.addChannel(peer, gen, kind, channel); }),
      session.on('channel.closed', ({ gen, kind }) => {
        const st = peer.channels[kind];
        if (st !== undefined && st.gen === gen) this.dropChannel(st, 'closed');
      }),
    );
    this.armFallback(peer);
    return () => {
      if (this.peers.get(peerId) === peer) this.detach(peerId);
    };
  }

  /** The peer left (or the session is gone): every channel, listener, timer and queue of the peer is released. */
  detach(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer === undefined) return;
    this.peers.delete(peerId);
    for (const off of peer.offs) off();
    peer.offs = [];
    for (const role of ['collab', 'file'] as const) {
      const st = peer.channels[role];
      if (st !== undefined) this.dropChannel(st, 'closed', true);
    }
    peer.channels = {};
    this.clearTimer(peer.fallbackTimer);
    peer.fallbackTimer = undefined;
    peer.fallbackActive = false;
  }

  dispose(): void {
    if (this.disposed) return;
    for (const id of [...this.peers.keys()]) this.detach(id);
    this.disposed = true;
    this.msgHandlers.clear();
    this.yjsHandlers.clear();
    this.fileHandlers.clear();
    this.eventHandlers.clear();
  }

  // ---- sending ----------------------------------------------------------------------------------------------

  /**
   * Sends one JSON message on channel 0 of `peerId`, fragmenting when it exceeds the effective frame. Resolves once every
   * frame is handed to the channel. Rejects with `MuxError` (never truncates). Private messages use this form only.
   */
  send(peerId: string, message: CollabMessage): Promise<void> {
    try {
      const st = this.openChannel(peerId, 'collab');
      const json = JSON.stringify(message);
      const frameMax = Math.min(DCFrameMaxBytes, effectiveMaxMessageSize(st.peer.session.maxMessageSize));
      const frames = utf8Length(json) <= frameMax ? [json] : fragmentJson(json, frameMax, uuidV7(this.clock));
      return this.enqueue(st, frames);
    } catch (e) {
      return Promise.reject(toMuxError(e));
    }
  }

  /**
   * Sends to every peer whose collab channel is open. Never rejects: one result per peer. `chat.msg {private:true}`
   * is refused for every peer (a private message goes to its recipient's channel with `send`).
   */
  async broadcast(message: CollabMessage): Promise<Map<string, MuxError | null>> {
    const out = new Map<string, MuxError | null>();
    if (message.t === 'chat.msg' && message.private) {
      for (const id of this.peers.keys()) out.set(id, new MuxError('private_broadcast'));
      return out;
    }
    await Promise.all(
      [...this.peers.keys()].map(async (id) => {
        try {
          await this.send(id, message);
          out.set(id, null);
        } catch (e) {
          out.set(id, toMuxError(e));
        }
      }),
    );
    return out;
  }

  /** Sends a Yjs frame on channel 0; a frame above the effective size is the Yjs layer's to split (7.2.3), so it rejects `too_large`. */
  sendYjs(peerId: string, kind: YjsKind, docId: string, data: Uint8Array): Promise<void> {
    try {
      const st = this.openChannel(peerId, 'collab');
      const frame = encodeYjsFrame(kind, docId, data);
      if (frame.byteLength > effectiveMaxMessageSize(st.peer.session.maxMessageSize)) throw new MuxError('too_large', 'yjs frame above maxMessageSize');
      return this.enqueue(st, [frame]);
    } catch (e) {
      return Promise.reject(toMuxError(e));
    }
  }

  /**
   * P5-T04 (file-transfer pacing): the frame size a transfer to `peerId` may use, `min(64 KiB, maxMessageSize)` ([02] 7.4.2).
   * `null` when the peer is unknown.
   */
  fileFrameBytes(peerId: string): number | null {
    const peer = this.peers.get(peerId);
    if (peer === undefined) return null;
    return Math.min(DCFileDefaultFrameBytes, effectiveMaxMessageSize(peer.session.maxMessageSize));
  }

  /**
   * P5-T04: resolves when the buffer of the channel (including what the mux still holds) is at or below the
   * `bufferedAmountLowThreshold` (1 MiB), checked now and after every `bufferedamountlow`. Event driven, no polling. Rejects
   * `MuxError` (`not_open`/`unknown_peer`, or `closed` when the channel ends first or `signal` aborts: the waiter is removed at once). The caller owns the stall timeout.
   */
  whenDrained(peerId: string, role: ChannelRole = 'file', signal?: AbortSignal): Promise<void> {
    try {
      const st = this.openChannel(peerId, role);
      if (st.channel.bufferedAmount + st.queuedBytes <= BUFFERED_LOW_BYTES) return Promise.resolve();
      if (signal?.aborted === true) throw new MuxError('closed', 'aborted');
      return new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject };
        st.drainWaiters.push(waiter);
        // an abandoned wait leaves no entry behind (and no listener on the signal)
        signal?.addEventListener(
          'abort',
          () => {
            const i = st.drainWaiters.indexOf(waiter);
            if (i >= 0) st.drainWaiters.splice(i, 1);
            reject(new MuxError('closed', 'aborted'));
          },
          { once: true },
        );
      });
    } catch (e) {
      return Promise.reject(toMuxError(e));
    }
  }

  private settleDrained(st: ChannelState): void {
    if (st.drainWaiters.length === 0 || st.channel.bufferedAmount + st.queuedBytes > BUFFERED_LOW_BYTES) return;
    const waiters = st.drainWaiters;
    st.drainWaiters = [];
    for (const w of waiters) w.resolve();
  }

  /** Sends one binary frame on channel 1 with backpressure (the file-transfer layer builds the 7.4.1 frame). */
  sendFileFrame(peerId: string, frame: ArrayBuffer | Uint8Array): Promise<void> {
    try {
      const st = this.openChannel(peerId, 'file');
      if (frame.byteLength > Math.min(DCFileDefaultFrameBytes, effectiveMaxMessageSize(st.peer.session.maxMessageSize))) throw new MuxError('too_large', 'file frame');
      return this.enqueue(st, [frame]);
    } catch (e) {
      return Promise.reject(toMuxError(e));
    }
  }

  // ---- internals: channel lifecycle ---------------------------------------------------------------------------

  private emit(event: MuxEvent): void {
    for (const fn of [...this.eventHandlers]) {
      this.safely(() => {
        fn(event);
      });
    }
  }
  private safely(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.logger?.warn('DataChannelMux: consumer threw', e);
    }
  }
  private clearTimer(handle: unknown): void {
    if (handle !== undefined) this.clock.clearTimeout(handle);
  }

  private addChannel(peer: PeerState, gen: number, kind: ChannelRole, channel: DataChannelLike): void {
    const role: ChannelRole = kind;
    // [02] 7.1: negotiated ids 0 (reliable-collab) and 1 (file-transfer); anything else is not ours
    if (channel.id !== (role === 'collab' ? DCChannelCollabID : DCChannelFileID) || this.peers.get(peer.id) !== peer) return;
    const previous = peer.channels[role];
    if (previous !== undefined) this.dropChannel(previous, 'closed');
    try {
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = BUFFERED_LOW_BYTES;
    } catch (e) {
      this.logger?.warn('DataChannelMux: channel setup', e);
    }
    const st: ChannelState = {
      role,
      gen,
      channel,
      peer,
      open: false,
      disposed: false,
      queue: [],
      queuedBytes: 0,
      stallTimer: undefined,
      backlog: [],
      converting: false,
      reassemblies: new Map(),
      reassemblyBytes: 0,
      completed: [],
      drainWaiters: [],
      remove: () => undefined,
    };
    const onOpen = (): void => {
      this.markOpen(st);
    };
    const onClose = (): void => {
      this.dropChannel(st, 'closed');
    };
    const onMessage = (ev: unknown): void => {
      this.onMessage(st, (ev as { data?: unknown }).data);
    };
    const onLow = (): void => {
      this.pump(st);
    };
    channel.addEventListener('open', onOpen);
    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onClose);
    channel.addEventListener('message', onMessage);
    channel.addEventListener('bufferedamountlow', onLow);
    st.remove = () => {
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onClose);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('bufferedamountlow', onLow);
    };
    peer.channels[role] = st;
    if (channel.readyState === 'open') this.markOpen(st);
  }

  private markOpen(st: ChannelState): void {
    if (st.disposed || st.open) return;
    st.open = true;
    if (st.role === 'collab') this.setFallback(st.peer, false);
    this.emit({ type: 'open', peerId: st.peer.id, channel: st.role });
    this.pump(st);
  }

  /**
   * Ends a channel: listeners and timers removed, partial reassemblies discarded, queued sends rejected (`closed`).
   * The transport is closed by the session that owns it (or by the flood path).
   */
  private dropChannel(st: ChannelState, reason: MuxErrorCode, quiet = false): void {
    if (st.disposed) return;
    st.disposed = true;
    const wasOpen = st.open;
    st.open = false;
    st.remove();
    this.clearTimer(st.stallTimer);
    st.stallTimer = undefined;
    for (const r of st.reassemblies.values()) this.clearTimer(r.timer);
    st.reassemblies.clear();
    st.reassemblyBytes = 0;
    st.completed = [];
    st.backlog = [];
    const queue = st.queue;
    st.queue = [];
    st.queuedBytes = 0;
    for (const q of queue) q.reject(new MuxError(reason));
    const waiters = st.drainWaiters;
    st.drainWaiters = [];
    for (const w of waiters) w.reject(new MuxError(reason));
    if (st.peer.channels.collab === st) delete st.peer.channels.collab;
    if (st.peer.channels.file === st) delete st.peer.channels.file;
    if (wasOpen) this.emit({ type: 'close', peerId: st.peer.id, channel: st.role });
    if (!quiet && st.role === 'collab' && this.peers.get(st.peer.id) === st.peer) this.armFallback(st.peer);
  }

  // ---- internals: fallback --------------------------------------------------------------------------------------

  private armFallback(peer: PeerState): void {
    this.clearTimer(peer.fallbackTimer);
    if (peer.channels.collab?.open === true) return;
    peer.fallbackTimer = this.clock.setTimeout(() => {
      peer.fallbackTimer = undefined;
      if (this.peers.get(peer.id) === peer && peer.channels.collab?.open !== true) this.setFallback(peer, true);
    }, FALLBACK_AFTER_MS);
  }
  private setFallback(peer: PeerState, active: boolean): void {
    if (active) {
      if (peer.fallbackActive) return;
      peer.fallbackActive = true;
    } else {
      this.clearTimer(peer.fallbackTimer);
      peer.fallbackTimer = undefined;
      if (!peer.fallbackActive) return;
      peer.fallbackActive = false;
    }
    this.emit({ type: 'fallback', peerId: peer.id, active });
  }

  // ---- internals: outbound --------------------------------------------------------------------------------------

  private openChannel(peerId: string, role: ChannelRole): ChannelState {
    const peer = this.peers.get(peerId);
    if (this.disposed || peer === undefined) throw new MuxError('unknown_peer');
    const st = peer.channels[role];
    if (st === undefined || !st.open || st.channel.readyState !== 'open') throw new MuxError('not_open');
    return st;
  }

  private enqueue(st: ChannelState, frames: (string | ArrayBuffer | Uint8Array)[]): Promise<void> {
    let bytes = 0;
    for (const f of frames) bytes += typeof f === 'string' ? utf8Length(f) : f.byteLength;
    if (st.queue.length + frames.length > MAX_QUEUED_ITEMS || st.queuedBytes + bytes > MAX_QUEUED_BYTES) return Promise.reject(new MuxError('queue_full'));
    const done: Promise<void>[] = frames.map(
      (data) =>
        new Promise<void>((resolve, reject) => {
          const size = typeof data === 'string' ? utf8Length(data) : data.byteLength;
          st.queue.push({ data, bytes: size, resolve, reject });
          st.queuedBytes += size;
        }),
    );
    this.pump(st);
    // one promise for the logical message; the others are observed so a rejection never goes unhandled
    return Promise.all(done).then(() => undefined);
  }

  /** Hands queued frames to the channel while the buffer is below the high-water mark; otherwise waits for `bufferedamountlow`. */
  private pump(st: ChannelState): void {
    if (st.disposed || !st.open) return;
    this.settleDrained(st);
    this.clearTimer(st.stallTimer);
    st.stallTimer = undefined;
    while (st.queue.length > 0) {
      if (st.channel.bufferedAmount > BUFFERED_HIGH_BYTES) {
        st.stallTimer = this.clock.setTimeout(() => {
          st.stallTimer = undefined;
          this.failQueue(st, 'stalled');
        }, STALL_TIMEOUT_MS);
        return;
      }
      const item = st.queue.shift() as Queued;
      st.queuedBytes -= item.bytes;
      try {
        st.channel.send(item.data as string & ArrayBuffer);
        item.resolve();
      } catch (e) {
        item.reject(new MuxError('send_failed', e instanceof Error ? e.message : undefined));
        this.failQueue(st, 'send_failed');
        return;
      }
    }
  }

  private failQueue(st: ChannelState, code: MuxErrorCode): void {
    const queue = st.queue;
    st.queue = [];
    st.queuedBytes = 0;
    for (const q of queue) q.reject(new MuxError(code));
  }

  // ---- internals: inbound ---------------------------------------------------------------------------------------

  private malformed(st: ChannelState, why: string): void {
    const peer = st.peer;
    if (st.disposed) return;
    const now = this.clock.now();
    peer.malformed = peer.malformed.filter((at) => now - at < MALFORMED_WINDOW_MS);
    peer.malformed.push(now);
    this.logger?.warn(`DataChannelMux: malformed frame (${why})`, { peerId: peer.id, channel: st.role });
    if (peer.malformed.length <= MALFORMED_LIMIT) return;
    peer.malformed = [];
    this.logger?.warn('DataChannelMux: malformed flood, closing the channel', { peerId: peer.id });
    this.emit({ type: 'flood', peerId: peer.id });
    const session = peer.session;
    const channel = st.channel;
    this.dropChannel(st, 'closed');
    try {
      channel.close();
    } catch {
      /* already closed */
    }
    try {
      session.rebuildAfterAbuse();
    } catch (e) {
      this.logger?.warn('DataChannelMux: restart request failed', e);
    }
  }

  private onMessage(st: ChannelState, data: unknown): void {
    if (st.disposed) return;
    if (st.converting) {
      if (st.backlog.length >= MAX_BLOB_BACKLOG) this.malformed(st, 'blob backlog');
      else st.backlog.push(data);
      return;
    }
    this.process(st, data);
  }

  private process(st: ChannelState, data: unknown): void {
    if (st.disposed) return;
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      // Firefox may hand over a Blob whatever `binaryType` says (7.1): convert, keeping the order of the frames behind it
      const cap = st.role === 'file' ? DCFileDefaultFrameBytes : DCYjsUpdateMaxBytes + YJS_HEADER + DCYjsDocIDMaxLen;
      if (data.size > cap) {
        this.malformed(st, 'blob too large');
        return;
      }
      st.converting = true;
      data.arrayBuffer().then(
        (buf) => {
          this.afterBlob(st, buf);
        },
        () => {
          this.afterBlob(st, null);
        },
      );
      return;
    }
    if (typeof data === 'string') {
      this.onText(st, data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.onBinary(st, data);
      return;
    }
    this.malformed(st, 'unsupported data type');
  }

  private afterBlob(st: ChannelState, buf: ArrayBuffer | null): void {
    st.converting = false;
    if (st.disposed) return;
    if (buf === null) this.malformed(st, 'blob unreadable');
    else this.onBinary(st, buf);
    while (this.canDrain(st)) this.process(st, st.backlog.shift());
  }

  private canDrain(st: ChannelState): boolean {
    return !st.disposed && !st.converting && st.backlog.length > 0;
  }

  private onBinary(st: ChannelState, buf: ArrayBuffer): void {
    if (st.role === 'file') {
      if (buf.byteLength > DCFileDefaultFrameBytes || buf.byteLength === 0) {
        this.malformed(st, 'file frame size');
        return;
      }
      for (const fn of [...this.fileHandlers]) {
        if (st.disposed) return; // a handler detached the peer
        this.safely(() => {
          fn(st.peer.id, buf);
        });
      }
      return;
    }
    const frame = decodeYjsFrame(buf);
    if (frame === null) {
      this.malformed(st, 'yjs frame');
      return;
    }
    for (const fn of [...this.yjsHandlers]) {
      if (st.disposed) return;
      this.safely(() => {
        fn(st.peer.id, frame);
      });
    }
  }

  private onText(st: ChannelState, s: string): void {
    if (st.role !== 'collab') {
      this.malformed(st, 'text on the file channel');
      return;
    }
    if (s.length > DCFrameMaxBytes || utf8Length(s) > DCFrameMaxBytes) {
      this.malformed(st, 'frame too large');
      return;
    }
    const obj = this.parseObject(s);
    if (obj === null) {
      this.malformed(st, 'not a JSON object');
      return;
    }
    if (isFragMessage(obj)) {
      this.onFrag(st, obj);
      return;
    }
    this.deliver(st, obj);
  }

  private parseObject(s: string): Record<string, unknown> | null {
    if (jsonDepthExceeds(s, JSONDepthMax)) return null;
    try {
      const v: unknown = JSON.parse(s);
      return isRecord(v) ? v : null;
    } catch {
      return null;
    }
  }

  private deliver(st: ChannelState, obj: Record<string, unknown>): void {
    const verdict = pick(this.table, obj);
    if (!verdict.ok) {
      if (verdict.malformed) this.malformed(st, 'invalid payload');
      return;
    }
    const handlers = this.msgHandlers.get(verdict.message.t);
    if (handlers === undefined) return;
    // the sender is the owner of the channel, whatever the payload said
    for (const fn of [...handlers]) {
      if (st.disposed) return;
      this.safely(() => {
        fn(st.peer.id, verdict.message);
      });
    }
  }

  private dropReassembly(st: ChannelState, fid: string): void {
    const r = st.reassemblies.get(fid);
    if (r === undefined) return;
    this.clearTimer(r.timer);
    st.reassemblies.delete(fid);
    st.reassemblyBytes -= r.bytes;
  }

  private onFrag(st: ChannelState, f: Record<string, unknown>): void {
    const { fid, i, n, d } = f;
    if (!isUuidV7(fid) || typeof i !== 'number' || typeof n !== 'number' || typeof d !== 'string') {
      this.malformed(st, 'frag shape');
      return;
    }
    if (!Number.isInteger(n) || n < 1 || n > DCFragCountMax || !Number.isInteger(i) || i < 0 || i >= n) {
      this.malformed(st, 'frag indices');
      return;
    }
    if (st.completed.includes(fid)) return; // late duplicate of a delivered message
    const size = utf8Length(d);
    let r = st.reassemblies.get(fid);
    if (r === undefined) {
      if (st.reassemblies.size >= MAX_REASSEMBLIES_PER_PEER) {
        this.malformed(st, 'too many reassemblies');
        return;
      }
      r = { n, parts: new Array<string | undefined>(n).fill(undefined), received: 0, bytes: 0, timer: undefined };
      const created = r;
      created.timer = this.clock.setTimeout(() => {
        if (st.reassemblies.get(fid) === created) this.dropReassembly(st, fid);
      }, FRAG_TIMEOUT_MS);
      st.reassemblies.set(fid, r);
    } else if (r.n !== n) {
      this.dropReassembly(st, fid);
      this.malformed(st, 'frag total changed');
      return;
    }
    const existing = r.parts[i];
    if (existing !== undefined) {
      if (existing !== d) {
        this.dropReassembly(st, fid);
        this.malformed(st, 'frag conflicting duplicate');
        return;
      }
      return; // identical duplicate: ignored
    }
    if (r.bytes + size > DCFragReassembledMaxBytes || st.reassemblyBytes + size > MAX_REASSEMBLY_BYTES_PER_PEER) {
      this.dropReassembly(st, fid);
      this.malformed(st, 'reassembly too large');
      return;
    }
    r.parts[i] = d;
    r.received++;
    r.bytes += size;
    st.reassemblyBytes += size;
    if (r.received < r.n) return;
    const json = r.parts.join('');
    this.dropReassembly(st, fid);
    st.completed.push(fid);
    if (st.completed.length > COMPLETED_FID_MEMORY) st.completed.shift();
    const obj = this.parseObject(json);
    if (obj === null || isFragMessage(obj)) {
      this.malformed(st, 'reassembled message');
      return;
    }
    this.deliver(st, obj);
  }
}

function isFragMessage(o: Record<string, unknown>): boolean {
  const { t } = o;
  return t === 'frag';
}

function toMuxError(e: unknown): MuxError {
  return e instanceof MuxError ? e : new MuxError('send_failed', e instanceof Error ? e.message : undefined);
}

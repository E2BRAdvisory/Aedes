/**
 * P2P file transfer engine ([02] 7.2.1, 7.3, 7.4, R6/R19-R21). Plain TypeScript (no React, no DOM besides the injected
 * `download`/`showSaveFilePicker` seams): it drives `DataChannelMux` (control JSON on channel 0, data frames on channel 1) and
 * reports through `onChange`. The signaling `file.meta`/`file.abort`/`file.receive_abort` are used ONLY as a fallback for a peer
 * whose DataChannel is not open (R20/R21); the authoritative offer and every cancellation go over the DataChannel.
 *
 * Constants (the shared ones come from `protocol.gen.ts`; line numbers are those of 02-SIGNALING-PROTOCOL.md):
 *   - frame 24 B header, chunk = frame - 24, frame = min(64 KiB, maxMessageSize)      7.4.1/7.4.2 (L2938-2955), `fileFrames.ts`
 *   - bufferedAmountLowThreshold 1 MiB, high-water 8 MiB, 30 s stall -> cancel "stalled"  7.4.3 (L2957-2962)
 *   - prefetch at most 2 chunks, `file.slice(a, b).arrayBuffer()` per chunk                7.4.3 (L2961)
 *   - 4 outgoing / 8 incoming transfers per peer, round robin one frame each               7.4.4 (L2965-2968)
 *   - offers expire after 120 s; `file.progress` every 4 MiB; partial data dropped at 10 min 7.3 step 2 (L2922), 7.2.1, 7.4.6
 *   - memory mode compacts into a Blob part every 16 MiB, bounded by `features.fileTransfer.maxBytes` 7.4.5 (L2978)
 *   - the receiver finalises when `receivedBytes == totalBytes` AND `file.done` arrived (any order) 7.3 step 4 (L2924)
 *
 * Sender states:   offered -> queued -> transferring -> finishing -> completed          (only `file.ack` completes)
 *                  offered -> rejected | expired;  transferring|finishing -> paused (channel lost) -> queued (receiver's resume
 *                  accept) | failed (10 min); any live state -> cancelled | failed.
 * Receiver states: announced (signaling `file.meta` only) -> offered -> accepting (save picker) -> transferring -> finishing
 *                  -> completed (the Blob/disk file is verified) ; offered -> rejected | expired;  transferring -> paused ->
 *                  transferring (resume accept on the new channel) ; any live state -> cancelled | failed.
 *
 * SHA-256 strategy (no dependency, bounded memory): the receiver hashes the frames in order as they arrive (`Sha256`, O(1) state;
 * it survives a channel rebuild because it only ever consumed the contiguous prefix it wrote). The sender hashes in a separate
 * sequential pass over `file.slice()` in 256 KiB reads, started when the offer is accepted and shared by all recipients of the same
 * `File` (one pass per broadcast). Being independent of the send cursor it is not disturbed by a resume (a hasher cannot rewind).
 * Cost: the file is read twice. Memory: one 256 KiB buffer per pass.
 *
 * A peer is hostile by hypothesis: every inbound frame is addressed by `transferId` AND the channel owner; unknown, duplicated or
 * foreign ids are dropped; data for a transfer that was not accepted, out of order, beyond `size`, or after `done` fails the
 * transfer (cancel `by:"receiver"`) and the partial file is discarded; a finished file whose size or digest differs from the
 * declared one is discarded and never reported as completed.
 */
import {
  DCCancelReceiver,
  DCCancelSender,
  DCChunkMaxBytes,
  DCChunkMinBytes,
  DCFileBlobCompactBytes,
  DCFileBufferedLowThreshold,
  DCFileDefaultFrameBytes,
  DCFileHighWaterBytes,
  DCFileIncomingPerPeerMax,
  DCFileOfferTimeoutSec,
  DCFileOutgoingPerPeerMax,
  DCFilePartialDiscardSec,
  DCFileProgressEveryBytes,
  DCFileStallTimeoutSec,
  type CollabMsg,
} from '../signaling/protocol.gen';
import { downloadBlob } from '../media/snapshot';
import { normalizeFileName } from '../signaling/normalize';
import { FRAME_HEADER_BYTES, bytesToHex, decodeDataFrame, encodeDataFrame } from './fileFrames';
import { isExecutableName, sanitizeFileName, sanitizeMime } from './fileNames';
import { DEFAULT_FILE_MAX_BYTES } from './DataChannelMux';
import { REAL_CLOCK, type SessionClock } from './PeerSession';
import { Sha256 } from './sha256';

// ---------------------------------------------------------------------------------------------------------------
// Constants (engine-local choices are marked; they only tighten the spec)
// ---------------------------------------------------------------------------------------------------------------

export const OFFER_TIMEOUT_MS = DCFileOfferTimeoutSec * 1000;
export const STALL_TIMEOUT_MS = DCFileStallTimeoutSec * 1000;
export const PARTIAL_DISCARD_MS = DCFilePartialDiscardSec * 1000;
export const PROGRESS_EVERY_BYTES = DCFileProgressEveryBytes;
export const HIGH_WATER_BYTES = DCFileHighWaterBytes;
export const LOW_THRESHOLD_BYTES = DCFileBufferedLowThreshold;
export const BLOB_COMPACT_BYTES = DCFileBlobCompactBytes;
/** Chunks read ahead per transfer ([02] 7.4.3). */
export const PREFETCH_CHUNKS = 2;
/** `file.done` -> `file.ack` patience of the sender (engine choice). */
export const ACK_TIMEOUT_MS = 2 * STALL_TIMEOUT_MS;
/** How long a receiver waits for `file.done` once every byte is in (engine choice: the stall timeout). */
export const DONE_TIMEOUT_MS = STALL_TIMEOUT_MS;
/** Unanswered incoming offers, per peer and in total (engine choice; more are rejected `busy`). */
export const MAX_PENDING_OFFERS_PER_PEER = 8;
export const MAX_PENDING_OFFERS_TOTAL = 32;
/** Outgoing transfers per peer that are waiting or running (the channel runs `DCFileOutgoingPerPeerMax` at a time). */
export const MAX_OUTGOING_PER_PEER = 16;
/** Terminal rows kept for the UI before the oldest is dropped. */
export const MAX_TERMINAL_KEPT = 64;
/** Bytes the receiver tolerates waiting for a slow disk before it cancels `receiver_slow` (engine choice). */
export const MAX_PENDING_WRITE_BYTES = 32 << 20;
/** SHA-256 pass read size of the sender. */
export const HASH_READ_BYTES = 256 << 10;
/** `size <= 1 GiB` -> digest on by default ([02] 7.4.5). */
export const SHA256_DEFAULT_MAX_BYTES = 1 << 30;
/** Frames between two yields to the event loop in the send loop. */
export const YIELD_EVERY_FRAMES = 32;
/** Rolling window of the speed estimate. */
export const SPEED_WINDOW_MS = 3000;
const PUBLISH_MIN_INTERVAL_MS = 100;
const MAX_ACK_RESENDS = 3;
/** Resume accepts one outgoing transfer honours (engine choice; each one rewinds the sender). */
const MAX_RESUMES = 20;
/**
 * Default of `features.fileTransfer.maxBytes` (2 GiB). Not taken from `FileBytesMaxDefault` of `protocol.gen.ts`: tygo emitted it
 * as `2 << 30`, which JavaScript evaluates in 32 bits to -2147483648 (reported to the backend owner).
 */
export { DEFAULT_FILE_MAX_BYTES } from './DataChannelMux';

// ---------------------------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------------------------

export type TransferStatus =
  | 'announced'
  | 'offered'
  | 'accepting'
  | 'queued'
  | 'transferring'
  | 'paused'
  | 'finishing'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed'
  | 'expired';
export type TransferDirection = 'send' | 'receive';
export type SaveMode = 'disk' | 'memory';

const TERMINAL: ReadonlySet<TransferStatus> = new Set(['completed', 'rejected', 'cancelled', 'failed', 'expired']);
export const isTerminalStatus = (s: TransferStatus): boolean => TERMINAL.has(s);

/** What the UI renders. `name` is already sanitised; `reason` is a stable code (never peer-supplied text). */
export interface TransferInfo {
  id: string;
  peerId: string;
  direction: TransferDirection;
  name: string;
  size: number;
  bytes: number;
  /** Bytes per second over a rolling window; 0 when idle. */
  speed: number;
  status: TransferStatus;
  executable: boolean;
  private: boolean;
  /** `signaling`: only the `file.meta` fallback has arrived (no DataChannel yet). */
  via: 'channel' | 'signaling';
  saveMode: SaveMode | null;
  /** Receiver, memory mode, verified: the Blob is held and `save()` can download it. */
  canSave: boolean;
  saved: boolean;
  /** SHA-256 verified (receiver) / confirmed by the peer (sender); `null` when no digest was involved. */
  verified: boolean | null;
  reason: string | null;
  createdAt: number;
}

/** A `File` (or anything shaped like one): read lazily, a chunk at a time. */
export interface FileSource {
  readonly name: string;
  readonly size: number;
  readonly type?: string;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

type FileMsgType = 'file.offer' | 'file.accept' | 'file.reject' | 'file.progress' | 'file.done' | 'file.ack' | 'file.cancel';
type FileMessage<T extends FileMsgType> = Extract<CollabMsg, { t: T }>;

/** What the engine needs of `DataChannelMux` (structural: the real class, or a fake). */
export interface FileTransport {
  on<T extends FileMsgType>(t: T, fn: (peerId: string, message: FileMessage<T>) => void): () => void;
  onFileFrame(fn: (peerId: string, frame: ArrayBuffer) => void): () => void;
  onEvent(fn: (event: { type: string; peerId?: string; channel?: string }) => void): () => void;
  send(peerId: string, message: CollabMsg): Promise<void>;
  sendFileFrame(peerId: string, frame: ArrayBuffer | Uint8Array): Promise<void>;
  isOpen(peerId: string, role?: 'collab' | 'file'): boolean;
  bufferedAmount(peerId: string, role?: 'collab' | 'file'): number;
  fileFrameBytes(peerId: string): number | null;
  whenDrained(peerId: string, role?: 'collab' | 'file', signal?: AbortSignal): Promise<void>;
}

/** Signaling fallbacks (R19-R21): used only for a peer whose DataChannel is not open. The wiring seals `meta` with the room codec. */
export interface FileSignalPort {
  /** `file.meta` to `peerId`. */
  announce(transferId: string, meta: { name: string; size: number; mime: string; sha256: boolean }, peerId: string): void;
  /** `file.abort` (sender cancels) to `peerId`. */
  abort(transferId: string, peerId: string): void;
  /** `file.receive_abort` (receiver cancels) to the sender `peerId`. */
  receiveAbort(transferId: string, peerId: string): void;
}

/** Subset of `FileSystemWritableFileStream` the engine uses. */
export interface WritableLike {
  write(chunk: { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}
export interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
}
/** `showSaveFilePicker`; must be invoked inside the accept click. */
export type SavePicker = (options: { suggestedName: string }) => Promise<FileHandleLike>;

export interface FileTransferLogger {
  warn(message: string, ...args: unknown[]): void;
}

export interface FileTransferOptions {
  transport: FileTransport;
  signal?: FileSignalPort;
  clock?: SessionClock;
  logger?: FileTransferLogger;
  onChange?: (info: TransferInfo) => void;
  /** A row dropped from memory (oldest terminal rows, `dismiss`). */
  onRemove?: (id: string) => void;
  /** `features.fileTransfer.enabled` (default true). */
  isEnabled?: () => boolean;
  /** `features.fileTransfer.maxBytes`, read at every offer. */
  getMaxBytes?: () => number;
  /** `undefined`: `globalThis.showSaveFilePicker` when present; `null`: no File System Access. */
  picker?: SavePicker | null;
  /** Download seam for memory mode. Default: `downloadBlob`. */
  download?: (blob: Blob, fileName: string) => void;
  makeBlob?: (parts: BlobPart[]) => Blob;
  /** Yield to the event loop (default `setTimeout 0`). */
  yieldTurn?: () => Promise<void>;
  randomBytes?: (n: number) => Uint8Array;
}

export type SendRefusal = 'disabled' | 'empty' | 'too_large' | 'no_peers' | 'too_many' | 'unsupported';
export interface SendResult {
  transferIds: string[];
  /** Whole send refused (`file` problem) or per-peer refusals. */
  refused: { peerId: string | null; reason: SendRefusal }[];
}

export type AcceptResult = 'accepted' | 'picker_cancelled' | 'not_offered' | 'too_large' | 'failed';

// ---------------------------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------------------------

interface Base {
  readonly id: string;
  readonly peerId: string;
  name: string;
  size: number;
  mime: string;
  chunk: number;
  sha256: boolean;
  private: boolean;
  status: TransferStatus;
  bytes: number;
  reason: string | null;
  via: 'channel' | 'signaling';
  verified: boolean | null;
  readonly createdAt: number;
  expiry: unknown;
  discard: unknown;
  samples: { at: number; bytes: number }[];
  lastPublish: number;
}

interface Read {
  seq: number;
  promise: Promise<ArrayBuffer | null>;
}

interface Out extends Base {
  readonly dir: 'send';
  readonly source: FileSource;
  readonly totalChunks: number;
  nextSeq: number;
  readSeq: number;
  reads: Read[];
  offerSent: boolean;
  doneSent: boolean;
  ackTimer: unknown;
  hash: HashJob | null;
  reportedBytes: number;
  resumes: number;
  /** Bumped whenever the `file.done` in progress becomes stale (pause, resume). */
  epoch: number;
}

interface In extends Base {
  readonly dir: 'receive';
  sink: ReceiveSink | null;
  hasher: Sha256 | null;
  expectedSeq: number;
  received: number;
  done: { sha256?: string; totalBytes: number; chunks: number } | null;
  writes: Promise<void>;
  pendingWrite: number;
  lastReported: number;
  doneTimer: unknown;
  finalizing: boolean;
  blob: Blob | null;
  saved: boolean;
  ackResends: number;
  ack: { ok: boolean; sha256Match?: boolean } | null;
  saveMode: SaveMode | null;
}

type Transfer = Out | In;

interface HashJob {
  promise: Promise<string | null>;
  refs: number;
  aborted: boolean;
}

/** Where received bytes go. */
interface ReceiveSink {
  write(offset: number, data: Uint8Array): Promise<void>;
  /** Commits the file; returns the Blob in memory mode. */
  finish(): Promise<Blob | null>;
  /** Drops everything written so far. Never throws. */
  discard(): Promise<void>;
  /** Bytes held in memory right now (test hook for the bound). */
  readonly heldBytes: number;
}

class DiskSink implements ReceiveSink {
  constructor(private readonly writable: WritableLike) {}
  readonly heldBytes = 0;
  write(offset: number, data: Uint8Array): Promise<void> {
    return this.writable.write({ type: 'write', position: offset, data });
  }
  async finish(): Promise<Blob | null> {
    await this.writable.close();
    return null;
  }
  async discard(): Promise<void> {
    try {
      await this.writable.abort();
    } catch {
      /* already closed or aborted */
    }
  }
}

/** Parts of 16 MiB compacted into a Blob (browsers back large Blobs by disk). Offsets must arrive in order. */
class MemorySink implements ReceiveSink {
  private blobs: Blob[] = [];
  private held: Uint8Array[] = [];
  private heldSize = 0;
  private written = 0;
  constructor(private readonly makeBlob: (parts: BlobPart[]) => Blob) {}
  get heldBytes(): number {
    return this.heldSize;
  }
  write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.written) return Promise.reject(new Error('out of order write'));
    this.held.push(data);
    this.heldSize += data.byteLength;
    this.written += data.byteLength;
    if (this.heldSize >= BLOB_COMPACT_BYTES) {
      this.blobs.push(this.makeBlob(this.held as BlobPart[]));
      this.held = [];
      this.heldSize = 0;
    }
    return Promise.resolve();
  }
  finish(): Promise<Blob | null> {
    // never `text/html`/SVG: the declared type of a peer is not trusted, the download is an opaque binary
    const parts: BlobPart[] = [...this.blobs, ...(this.held as BlobPart[])];
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    this.blobs = [];
    this.held = [];
    this.heldSize = 0;
    return Promise.resolve(blob);
  }
  discard(): Promise<void> {
    this.blobs = [];
    this.held = [];
    this.heldSize = 0;
    return Promise.resolve();
  }
}

const defaultPicker = (): SavePicker | null => {
  const fn = (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  return typeof fn === 'function' ? (o) => (fn as (o: { suggestedName: string }) => Promise<FileHandleLike>).call(globalThis, o) : null;
};

const safeReason = (r: string | undefined): string => (r !== undefined && /^[a-z_]{1,32}$/.test(r) ? r : 'unknown');

// ---------------------------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------------------------

export class FileTransfer {
  private readonly tp: FileTransport;
  private readonly signal: FileSignalPort | undefined;
  private readonly clock: SessionClock;
  private readonly log: FileTransferLogger | undefined;
  private readonly onChange: ((info: TransferInfo) => void) | undefined;
  private readonly onRemove: ((id: string) => void) | undefined;
  private readonly isEnabled: () => boolean;
  private readonly getMaxBytes: () => number;
  private readonly picker: SavePicker | null;
  private readonly download: (blob: Blob, fileName: string) => void;
  private readonly makeBlob: (parts: BlobPart[]) => Blob;
  private readonly yieldTurn: () => Promise<void>;
  private readonly random: (n: number) => Uint8Array;
  private readonly items = new Map<string, Transfer>();
  private readonly hashJobs = new WeakMap<object, HashJob>();
  private readonly pumping = new Set<string>();
  private readonly answered = new Set<string>();
  /** The send loop's wait for `bufferedamountlow`, per peer: cancelled when nothing is left to send (releases the stall timer). */
  private readonly drainWaits = new Map<string, () => void>();
  private readonly offs: (() => void)[] = [];
  private disposed = false;

  constructor(options: FileTransferOptions) {
    this.tp = options.transport;
    this.signal = options.signal;
    this.clock = options.clock ?? REAL_CLOCK;
    this.log = options.logger;
    this.onChange = options.onChange;
    this.onRemove = options.onRemove;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getMaxBytes = options.getMaxBytes ?? (() => DEFAULT_FILE_MAX_BYTES);
    this.picker = options.picker === undefined ? defaultPicker() : options.picker;
    this.download = options.download ?? ((blob, name) => { downloadBlob(blob, name); });
    this.makeBlob = options.makeBlob ?? ((parts) => new Blob(parts, { type: 'application/octet-stream' }));
    this.yieldTurn = options.yieldTurn ?? (() => new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 0); }));
    this.random = options.randomBytes ?? ((n) => globalThis.crypto.getRandomValues(new Uint8Array(n)));

    const tp = this.tp;
    this.offs.push(
      tp.on('file.offer', (peer, m) => { this.onOffer(peer, m); }),
      tp.on('file.accept', (peer, m) => { this.onAccept(peer, m); }),
      tp.on('file.reject', (peer, m) => { this.onReject(peer, m); }),
      tp.on('file.progress', (peer, m) => { this.onProgress(peer, m); }),
      tp.on('file.done', (peer, m) => { this.onDone(peer, m); }),
      tp.on('file.ack', (peer, m) => { this.onAck(peer, m); }),
      tp.on('file.cancel', (peer, m) => { this.onCancel(peer, m); }),
      tp.onFileFrame((peer, frame) => { this.onFrame(peer, frame); }),
      tp.onEvent((event) => {
        if (event.peerId === undefined) return;
        if (event.type === 'close') this.onChannelClosed(event.peerId);
        else if (event.type === 'open') this.onChannelOpen(event.peerId);
      }),
    );
  }

  // ---- queries ------------------------------------------------------------------------------------------------

  supportsDiskSave(): boolean {
    return this.picker !== null;
  }
  list(): TransferInfo[] {
    return [...this.items.values()].map((t) => this.info(t));
  }
  /** Test hook: bytes this receiver holds in memory for `id` (parts not yet compacted). */
  heldBytes(id: string): number {
    const t = this.items.get(id);
    return t?.dir === 'receive' && t.sink !== null ? t.sink.heldBytes : 0;
  }
  /** Test hook: chunks read ahead and not yet framed, summed over the outgoing transfers. */
  readAheadChunks(): number {
    let n = 0;
    for (const t of this.items.values()) if (t.dir === 'send') n += t.reads.length;
    return n;
  }

  // ---- sending ------------------------------------------------------------------------------------------------

  /**
   * Offers `file` to each of `peerIds` (an independent transfer, with its own `transferId`, per peer: 7.4.4). A private file
   * has one recipient. The user decides per recipient; nothing starts before the receiver accepts.
   */
  send(file: FileSource, peerIds: readonly string[], options: { sha256?: boolean; private?: boolean } = {}): SendResult {
    const result: SendResult = { transferIds: [], refused: [] };
    if (this.isGone()) return result;
    const peers = [...new Set(peerIds)];
    if (!this.isEnabled()) return { transferIds: [], refused: [{ peerId: null, reason: 'disabled' }] };
    if (!Number.isSafeInteger(file.size) || file.size < 1) return { transferIds: [], refused: [{ peerId: null, reason: 'empty' }] };
    if (file.size > this.getMaxBytes()) return { transferIds: [], refused: [{ peerId: null, reason: 'too_large' }] };
    if (peers.length === 0) return { transferIds: [], refused: [{ peerId: null, reason: 'no_peers' }] };
    const name = sanitizeFileName(file.name);
    const wantHash = options.sha256 ?? file.size <= SHA256_DEFAULT_MAX_BYTES;
    const isPrivate = options.private ?? peers.length === 1;
    for (const peerId of peers) {
      const live = [...this.items.values()].filter((t) => t.dir === 'send' && t.peerId === peerId && !isTerminalStatus(t.status)).length;
      if (live >= MAX_OUTGOING_PER_PEER) {
        result.refused.push({ peerId, reason: 'too_many' });
        continue;
      }
      const frame = this.tp.fileFrameBytes(peerId) ?? DCFileDefaultFrameBytes;
      const chunk = Math.min(frame, DCFileDefaultFrameBytes) - FRAME_HEADER_BYTES;
      if (chunk < DCChunkMinBytes) {
        result.refused.push({ peerId, reason: 'unsupported' });
        continue;
      }
      const t: Out = {
        ...this.base(this.newId(), peerId, name, file.size, sanitizeMime(file.type ?? ''), Math.min(chunk, DCChunkMaxBytes), wantHash, isPrivate),
        dir: 'send',
        source: file,
        totalChunks: Math.ceil(file.size / Math.min(chunk, DCChunkMaxBytes)),
        nextSeq: 0,
        readSeq: 0,
        reads: [],
        offerSent: false,
        doneSent: false,
        ackTimer: undefined,
        hash: null,
        reportedBytes: 0,
        resumes: 0,
        epoch: 0,
      };
      t.status = 'offered';
      this.items.set(t.id, t);
      result.transferIds.push(t.id);
      this.armExpiry(t);
      this.publish(t, true);
      this.offer(t);
    }
    this.prune();
    return result;
  }

  // ---- receiving: user actions --------------------------------------------------------------------------------

  /**
   * Accepts an offer. Call it from the click handler: with `toDisk` the save picker is opened before anything is awaited (a user
   * gesture is required), and the file is written in place; otherwise it accumulates in memory (bounded by `maxBytes`).
   */
  async accept(id: string, options: { toDisk?: boolean } = {}): Promise<AcceptResult> {
    const t = this.items.get(id);
    if (this.isGone() || t?.dir !== 'receive' || t.status !== 'offered') return 'not_offered';
    if (t.size > this.getMaxBytes()) {
      this.finishLive(t, 'rejected', 'too_large');
      this.sendReject(t, 'too_large');
      return 'too_large';
    }
    let picking: Promise<FileHandleLike> | null = null;
    const picker = this.picker;
    if (options.toDisk === true && picker !== null) {
      try {
        picking = picker({ suggestedName: t.name }); // synchronously inside the gesture
      } catch {
        picking = null;
      }
    }
    t.status = 'accepting';
    this.armWatch(t, PARTIAL_DISCARD_MS); // the user may take a while at the picker, not forever
    this.publish(t, true);
    let sink: ReceiveSink;
    let mode: SaveMode = 'memory';
    if (picking !== null) {
      try {
        const handle = await picking;
        sink = new DiskSink(await handle.createWritable());
        mode = 'disk';
      } catch (e) {
        if (this.isGone() || !this.is(t, 'accepting')) return 'failed';
        // the user dismissed the picker: back to the offer; any other failure: memory mode is still possible
        if (e instanceof Error && e.name === 'AbortError') {
          t.status = 'offered';
          this.publish(t, true);
          return 'picker_cancelled';
        }
        sink = new MemorySink(this.makeBlob);
      }
    } else {
      sink = new MemorySink(this.makeBlob);
    }
    if (this.isGone() || !this.is(t, 'accepting')) {
      void sink.discard();
      return 'failed';
    }
    t.sink = sink;
    t.saveMode = mode;
    t.hasher = t.sha256 ? new Sha256() : null;
    t.expectedSeq = 0;
    t.received = 0;
    t.bytes = 0;
    this.clear(t, 'expiry');
    t.status = 'transferring';
    this.armWatch(t, PARTIAL_DISCARD_MS); // before the first frame the sender may be holding us in its queue (7.4.4): 10 min
    this.publish(t, true);
    this.sendResume(t);
    return 'accepted';
  }

  /** Declines an offer. */
  reject(id: string): void {
    const t = this.items.get(id);
    if (t?.dir !== 'receive' || (t.status !== 'offered' && t.status !== 'announced')) return;
    this.finishLive(t, 'rejected', 'declined');
    this.sendReject(t, 'declined');
  }

  /** Cancels a live transfer, either side: `file.cancel` on the DataChannel, the signaling fallback when it is not open. */
  cancel(id: string, reason?: string): void {
    const t = this.items.get(id);
    if (t === undefined || isTerminalStatus(t.status)) return;
    this.cancelOut(t, reason);
    this.finishLive(t, 'cancelled', reason !== undefined ? safeReason(reason) : 'local');
  }

  /** Memory mode, verified: hands the Blob to the browser as a download with a safe name; the Blob is released afterwards. */
  save(id: string): boolean {
    const t = this.items.get(id);
    if (t?.dir !== 'receive' || t.status !== 'completed' || t.blob === null) return false;
    const blob = t.blob;
    t.blob = null;
    t.saved = true;
    try {
      this.download(blob, sanitizeFileName(t.name));
    } catch (e) {
      t.blob = blob;
      t.saved = false;
      this.log?.warn('FileTransfer: download failed', e);
      return false;
    }
    this.publish(t, true);
    return true;
  }

  /** Forgets a terminal row (and its held Blob). */
  dismiss(id: string): void {
    const t = this.items.get(id);
    if (t === undefined || !isTerminalStatus(t.status)) return;
    this.drop(t);
  }

  /** The peer left the room: its transfers end, their handles and parts are released. No message is sent. */
  peerLeft(peerId: string): void {
    for (const t of [...this.items.values()]) {
      if (t.peerId !== peerId) continue;
      if (!isTerminalStatus(t.status)) this.finishLive(t, 'failed', 'peer_left');
    }
  }

  // ---- signaling fallbacks (R19-R21) --------------------------------------------------------------------------

  /** `file.meta` from `peerId` (already opened by the relay codec): an announcement; the DataChannel offer is authoritative. */
  onSignalMeta(peerId: string, transferId: string, meta: unknown): void {
    if (this.isGone() || !this.isEnabled() || this.items.has(transferId) || !/^[0-9a-f]{32}$/.test(transferId)) return;
    if (typeof meta !== 'object' || meta === null) return;
    const m = meta as Record<string, unknown>;
    const name = typeof m['name'] === 'string' ? normalizeFileName(m['name']) : null;
    const size = m['size'];
    if (name === null || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > this.getMaxBytes()) return;
    if (typeof m['mime'] !== 'string' || typeof (m['sha256'] ?? false) !== 'boolean') return;
    if (!this.hasRoomForOffer(peerId)) return;
    const t = this.newIn(transferId, peerId, name, size, sanitizeMime(m['mime']), DCChunkMaxBytes, m['sha256'] === true, false, 'announced', 'signaling');
    this.armExpiry(t);
    this.publish(t, true);
  }

  /** `file.abort` from `peerId`: the sender cancelled. */
  onSignalAbort(peerId: string, transferId: string): void {
    const t = this.items.get(transferId);
    if (t?.dir === 'receive' && t.peerId === peerId && !isTerminalStatus(t.status)) this.finishLive(t, 'cancelled', 'sender');
  }

  /** `file.receive_abort` from `peerId`: the receiver cancelled. */
  onSignalReceiveAbort(peerId: string, transferId: string): void {
    const t = this.items.get(transferId);
    if (t?.dir === 'send' && t.peerId === peerId && !isTerminalStatus(t.status)) this.finishLive(t, 'cancelled', 'receiver');
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const t of this.items.values()) {
      this.clearAll(t);
      if (t.dir === 'send') {
        t.reads = [];
        this.releaseHash(t);
      } else {
        const sink = t.sink;
        t.sink = null;
        t.hasher = null;
        t.blob = null;
        if (sink !== null && t.status !== 'completed') void sink.discard();
      }
      t.status = isTerminalStatus(t.status) ? t.status : 'cancelled';
    }
    for (const cancel of [...this.drainWaits.values()]) cancel();
    this.items.clear();
    this.answered.clear();
    this.pumping.clear();
  }

  // ===============================================================================================================
  // internals
  // ===============================================================================================================

  private newId(): string {
    for (;;) {
      const id = bytesToHex(this.random(16));
      if (!this.items.has(id)) return id;
    }
  }

  private base(id: string, peerId: string, name: string, size: number, mime: string, chunk: number, sha: boolean, priv: boolean): Base {
    return {
      id,
      peerId,
      name,
      size,
      mime,
      chunk,
      sha256: sha,
      private: priv,
      status: 'offered',
      bytes: 0,
      reason: null,
      via: 'channel',
      verified: null,
      createdAt: this.clock.now(),
      expiry: undefined,
      discard: undefined,
      samples: [],
      lastPublish: 0,
    };
  }

  private newIn(id: string, peerId: string, name: string, size: number, mime: string, chunk: number, sha: boolean, priv: boolean, status: TransferStatus, via: 'channel' | 'signaling'): In {
    const t: In = {
      ...this.base(id, peerId, sanitizeFileName(name), size, mime, chunk, sha, priv),
      dir: 'receive',
      sink: null,
      hasher: null,
      expectedSeq: 0,
      received: 0,
      done: null,
      writes: Promise.resolve(),
      pendingWrite: 0,
      lastReported: 0,
      doneTimer: undefined,
      finalizing: false,
      blob: null,
      saved: false,
      ackResends: 0,
      ack: null,
      saveMode: null,
    };
    t.status = status;
    t.via = via;
    this.items.set(id, t);
    return t;
  }

  /** True once `dispose()` ran; a method so TypeScript does not narrow it away across an `await`. */
  private isGone(): boolean {
    return this.disposed;
  }

  /** Status check that TypeScript cannot narrow away across an `await` (another event may have ended the transfer meanwhile). */
  private is(t: Transfer, status: TransferStatus): boolean {
    return t.status === status;
  }

  private info(t: Transfer): TransferInfo {
    const rx = t.dir === 'receive' ? t : null;
    return {
      id: t.id,
      peerId: t.peerId,
      direction: t.dir,
      name: t.name,
      size: t.size,
      bytes: t.bytes,
      speed: this.speedOf(t),
      status: t.status,
      executable: isExecutableName(t.name),
      private: t.private,
      via: t.via,
      saveMode: rx?.saveMode ?? null,
      canSave: rx !== null && rx.status === 'completed' && rx.blob !== null,
      saved: rx?.saved ?? false,
      verified: t.verified,
      reason: t.reason,
      createdAt: t.createdAt,
    };
  }

  private publish(t: Transfer, force = false): void {
    if (this.isGone() || this.onChange === undefined) return;
    const now = this.clock.now();
    if (!force && now - t.lastPublish < PUBLISH_MIN_INTERVAL_MS) return;
    t.lastPublish = now;
    try {
      this.onChange(this.info(t));
    } catch (e) {
      this.log?.warn('FileTransfer: onChange threw', e);
    }
  }

  private sample(t: Transfer): void {
    const now = this.clock.now();
    t.samples.push({ at: now, bytes: t.bytes });
    while (t.samples.length > 1 && now - (t.samples[0] as { at: number }).at > SPEED_WINDOW_MS) t.samples.shift();
  }
  private speedOf(t: Transfer): number {
    if (t.status !== 'transferring' || t.samples.length < 2) return 0;
    const first = t.samples[0] as { at: number; bytes: number };
    const last = t.samples[t.samples.length - 1] as { at: number; bytes: number };
    const dt = last.at - first.at;
    return dt > 0 ? Math.max(0, ((last.bytes - first.bytes) * 1000) / dt) : 0;
  }
  private progress(t: Transfer, bytes: number): void {
    t.bytes = bytes;
    this.sample(t);
    this.publish(t);
  }

  // ---- timers ---------------------------------------------------------------------------------------------------

  private clear(t: Transfer, which: 'expiry' | 'discard'): void {
    if (t[which] !== undefined) this.clock.clearTimeout(t[which]);
    t[which] = undefined;
  }
  private clearAll(t: Transfer): void {
    this.clear(t, 'expiry');
    this.clear(t, 'discard');
    if (t.dir === 'send') {
      if (t.ackTimer !== undefined) this.clock.clearTimeout(t.ackTimer);
      t.ackTimer = undefined;
    } else {
      if (t.doneTimer !== undefined) this.clock.clearTimeout(t.doneTimer);
      t.doneTimer = undefined;
    }
  }
  private armExpiry(t: Transfer): void {
    this.clear(t, 'expiry');
    t.expiry = this.clock.setTimeout(() => {
      t.expiry = undefined;
      if (t.status !== 'offered' && t.status !== 'announced') return;
      // the sender tells the receiver, who may have accepted just now (DataChannel, or file.abort when it is not open)
      if (t.dir === 'send') this.cancelOut(t, 'expired');
      this.finishLive(t, 'expired', 'expired');
    }, OFFER_TIMEOUT_MS);
  }
  /**
   * Inactivity watchdog (the `discard` slot). Paused (channel lost) or waiting for the save picker: partial data without progress
   * is dropped after 10 min ([02] 7.4.6, L2975). The same 10 min apply to an accepted receiver until the FIRST frame (accept or
   * resume): the sender may keep the transfer queued behind its 4 running ones ([02] 7.4.4) and the receiver cannot know. Once data
   * flows, 30 s without a frame make it give up ([02] 7.4.3, L2962: the stall rule, applied to a sender that went silent). On expiry the other side is told
   * (`file.cancel{reason:"stalled"}`, or the signaling fallback when the channel is closed), then slot, parts and writer are freed.
   */
  private armWatch(t: Transfer, ms: number): void {
    this.clear(t, 'discard');
    t.discard = this.clock.setTimeout(() => {
      t.discard = undefined;
      if (t.status === 'paused' || (t.dir === 'receive' && (t.status === 'accepting' || t.status === 'transferring'))) {
        this.cancelOut(t, 'stalled');
        this.finishLive(t, 'failed', 'timeout');
      }
    }, ms);
  }
  private armDiscard(t: Transfer): void {
    this.armWatch(t, PARTIAL_DISCARD_MS);
  }

  // ---- terminal handling ----------------------------------------------------------------------------------------

  /** Ends a live transfer locally: timers, reads, hash job and sink are released; the row stays for the UI. */
  private finishLive(t: Transfer, status: TransferStatus, reason: string | null): void {
    if (isTerminalStatus(t.status)) return;
    t.status = status;
    t.reason = reason;
    this.clearAll(t);
    if (t.dir === 'send') {
      t.reads = [];
      this.releaseHash(t);
    } else {
      const sink = t.sink;
      t.sink = null;
      t.hasher = null;
      t.pendingWrite = 0;
      if (sink !== null) void sink.discard();
    }
    t.samples = [];
    this.publish(t, true);
    this.prune();
    if (t.dir === 'send') {
      this.promote(t.peerId);
      this.idleCheck(t.peerId);
    }
  }

  private drop(t: Transfer): void {
    this.clearAll(t);
    if (t.dir === 'receive') t.blob = null;
    this.items.delete(t.id);
    this.onRemove?.(t.id);
  }

  private prune(): void {
    const terminal = [...this.items.values()].filter((t) => isTerminalStatus(t.status));
    // rows that still hold a verified file the user has not saved go last: they are the ones to keep
    const held = (t: Transfer): number => (t.dir === 'receive' && t.blob !== null ? 1 : 0);
    terminal.sort((a, b) => held(a) - held(b));
    for (let i = 0; i < terminal.length - MAX_TERMINAL_KEPT; i++) this.drop(terminal[i] as Transfer);
  }

  // ---- messages out ---------------------------------------------------------------------------------------------

  private ctl(peerId: string, message: CollabMsg): Promise<boolean> {
    return this.tp.send(peerId, message).then(
      () => true,
      (e: unknown) => {
        this.log?.warn('FileTransfer: control message not sent', { peerId, t: message.t, code: (e as { code?: string }).code });
        return false;
      },
    );
  }

  private channelsOpen(peerId: string): boolean {
    return this.tp.isOpen(peerId, 'collab') && this.tp.isOpen(peerId, 'file');
  }

  /** The offer on channel 0, or `file.meta` through the server when the channels are not open yet (re-offered on open). */
  private offer(t: Out): void {
    if (this.channelsOpen(t.peerId)) {
      t.offerSent = true;
      this.clear(t, 'expiry');
      this.armExpiry(t);
      void this.ctl(t.peerId, {
        t: 'file.offer',
        transferId: t.id,
        name: t.name,
        size: t.size,
        mime: t.mime,
        chunkBytes: t.chunk,
        sha256: t.sha256,
        private: t.private,
      }).then((ok) => {
        if (!ok && !this.isGone()) t.offerSent = false;
      });
    } else {
      this.signal?.announce(t.id, { name: t.name, size: t.size, mime: t.mime, sha256: t.sha256 }, t.peerId);
    }
  }

  private cancelOut(t: Transfer, reason?: string): void {
    if (t.status === 'announced' && t.dir === 'receive') {
      this.signal?.receiveAbort(t.id, t.peerId);
      return;
    }
    const by = t.dir === 'send' ? DCCancelSender : DCCancelReceiver;
    if (this.tp.isOpen(t.peerId, 'collab')) {
      void this.ctl(t.peerId, { t: 'file.cancel', transferId: t.id, by, ...(reason !== undefined ? { reason: safeReason(reason) } : {}) });
    } else if (t.dir === 'send') {
      this.signal?.abort(t.id, t.peerId);
    } else {
      this.signal?.receiveAbort(t.id, t.peerId);
    }
  }

  private sendReject(t: In, reason: 'declined' | 'too_large' | 'busy'): void {
    if (this.tp.isOpen(t.peerId, 'collab')) void this.ctl(t.peerId, { t: 'file.reject', transferId: t.id, reason });
    else this.signal?.receiveAbort(t.id, t.peerId);
  }

  /** `file.accept{resumeFrom: received}` on the (new) channel 0; when the channel is not open the transfer waits paused. */
  private sendResume(t: In): void {
    if (!this.channelsOpen(t.peerId)) {
      this.pause(t);
      return;
    }
    void this.ctl(t.peerId, { t: 'file.accept', transferId: t.id, ...(t.received > 0 ? { resumeFrom: t.received } : {}) }).then((ok) => {
      if (!ok && !this.isGone() && t.status === 'transferring') this.pause(t);
    });
  }

  private pause(t: Transfer): void {
    if (t.status !== 'transferring' && t.status !== 'queued' && !(t.dir === 'send' && t.status === 'finishing')) return;
    if (t.dir === 'send') {
      if (t.ackTimer !== undefined) this.clock.clearTimeout(t.ackTimer);
      t.ackTimer = undefined;
      t.epoch++;
    }
    t.status = 'paused';
    t.samples = [];
    this.armDiscard(t);
    this.publish(t, true);
    if (t.dir === 'send') this.idleCheck(t.peerId);
  }

  // ---- channel events -------------------------------------------------------------------------------------------

  private onChannelClosed(peerId: string): void {
    for (const t of this.items.values()) {
      if (t.peerId !== peerId) continue;
      if (t.dir === 'send') {
        t.reads = [];
        if (t.status === 'transferring' || t.status === 'queued') {
          t.readSeq = t.nextSeq; // the frames in flight are lost: the receiver tells where to resume (7.4.6)
          this.pause(t);
        } else if (t.status === 'finishing') {
          this.pause(t);
        }
      } else if (t.status === 'transferring') {
        this.pause(t);
      }
    }
  }

  private onChannelOpen(peerId: string): void {
    if (this.isGone() || !this.channelsOpen(peerId)) return;
    for (const t of [...this.items.values()]) {
      if (t.peerId !== peerId || isTerminalStatus(t.status)) continue;
      if (t.dir === 'send') {
        if (t.status === 'offered') this.offer(t);
        else if (t.status === 'paused' && (t.doneSent || t.nextSeq >= t.totalChunks)) void this.resendDone(t);
      } else if (t.status === 'paused') {
        t.status = 'transferring';
        this.armWatch(t, PARTIAL_DISCARD_MS); // a resumed transfer may be queued again by the sender: 10 min until its first frame
        this.publish(t, true);
        this.sendResume(t);
      } else if (t.status === 'completed' || t.ack !== null) {
        this.resendAck(t);
      }
    }
  }

  // ---- inbound control: sender side -----------------------------------------------------------------------------

  private outOf(peerId: string, id: string): Out | null {
    const t = this.items.get(id);
    return t?.dir === 'send' && t.peerId === peerId ? t : null;
  }
  private inOf(peerId: string, id: string): In | null {
    const t = this.items.get(id);
    return t?.dir === 'receive' && t.peerId === peerId ? t : null;
  }

  /** A reply (accept, reject, resume) for a transfer that is already over: the peer is told at once so it does not hang. */
  private answerTerminal(t: Out): void {
    if (this.answered.has(t.id)) return; // one answer per id: a peer cannot make us echo cancels
    this.answered.add(t.id);
    this.cancelOut(t, t.status === 'expired' ? 'expired' : 'cancelled');
  }

  private onAccept(peerId: string, m: FileMessage<'file.accept'>): void {
    const t = this.outOf(peerId, m.transferId);
    if (t === null) return;
    if (isTerminalStatus(t.status)) {
      this.answerTerminal(t);
      return;
    }
    const from = m.resumeFrom ?? 0;
    if (t.status === 'offered') {
      if (from !== 0) {
        this.protocolError(t, 'bad_resume');
        return;
      }
    } else if (t.status === 'paused' || (t.status === 'finishing' && from < t.size)) {
      // resume after a rebuild (7.4.6); a `finishing` sender whose receiver lost frames restarts from where it says
      if (from > t.size || ++t.resumes > MAX_RESUMES) {
        this.protocolError(t, 'bad_resume');
        return;
      }
    } else {
      return; // a duplicate or late accept
    }
    this.clear(t, 'expiry');
    this.clear(t, 'discard');
    if (t.ackTimer !== undefined) this.clock.clearTimeout(t.ackTimer);
    t.ackTimer = undefined;
    t.doneSent = false;
    t.epoch++;
    // 7.4.6: resume at the chunk that holds `from`; every chunk before it is already stored by the receiver
    t.nextSeq = from >= t.size ? t.totalChunks : Math.floor(from / t.chunk);
    t.readSeq = t.nextSeq;
    t.reads = [];
    t.bytes = Math.min(t.size, t.nextSeq * t.chunk);
    t.samples = [];
    t.status = 'queued';
    if (t.sha256) this.startHash(t);
    this.publish(t, true);
    if (t.nextSeq >= t.totalChunks) {
      void this.finishSending(t);
      return;
    }
    this.promote(peerId);
    void this.pumpPeer(peerId);
  }

  private onReject(peerId: string, m: FileMessage<'file.reject'>): void {
    const t = this.outOf(peerId, m.transferId);
    if (t !== null && isTerminalStatus(t.status)) {
      this.answerTerminal(t);
      return;
    }
    if (t?.status !== 'offered') return;
    this.finishLive(t, 'rejected', m.reason);
  }

  private onProgress(peerId: string, m: FileMessage<'file.progress'>): void {
    const t = this.outOf(peerId, m.transferId);
    if (t === null || isTerminalStatus(t.status)) return;
    if (m.receivedBytes > t.size) {
      this.protocolError(t, 'bad_progress');
      return;
    }
    t.reportedBytes = Math.max(t.reportedBytes, m.receivedBytes);
  }

  private onAck(peerId: string, m: FileMessage<'file.ack'>): void {
    const t = this.outOf(peerId, m.transferId);
    if (t?.status !== 'finishing') return;
    if (m.ok && m.sha256Match !== false) {
      t.verified = t.sha256 ? m.sha256Match === true : null;
      t.bytes = t.size;
      this.finishLive(t, 'completed', null);
    } else {
      this.finishLive(t, 'failed', t.sha256 && m.sha256Match === false ? 'hash_mismatch' : 'receiver_failed');
    }
  }

  private onCancel(peerId: string, m: FileMessage<'file.cancel'>): void {
    const t = this.items.get(m.transferId);
    if (t === undefined || t.peerId !== peerId || isTerminalStatus(t.status)) return;
    // the side that cancelled must be the other end of this transfer
    if ((t.dir === 'send' && m.by !== DCCancelReceiver) || (t.dir === 'receive' && m.by !== DCCancelSender)) return;
    if (m.reason === 'expired' && t.dir === 'receive') {
      this.finishLive(t, 'expired', 'expired');
      return;
    }
    this.finishLive(t, 'cancelled', m.reason === 'stalled' ? 'stalled' : t.dir === 'send' ? 'receiver' : 'sender');
  }

  /** A peer broke the protocol: the transfer ends, the peer is told (best effort), nothing it sent is kept. */
  private protocolError(t: Transfer, reason: string): void {
    this.log?.warn('FileTransfer: protocol error', { peerId: t.peerId, reason });
    this.cancelOut(t, reason === 'corrupt' ? 'corrupt' : reason);
    this.finishLive(t, 'failed', reason);
  }

  // ---- send loop ------------------------------------------------------------------------------------------------

  private activeOut(peerId: string): Out[] {
    const out: Out[] = [];
    for (const t of this.items.values()) if (t.dir === 'send' && t.peerId === peerId && t.status === 'transferring') out.push(t);
    return out;
  }

  /** Starts queued transfers while fewer than `DCFileOutgoingPerPeerMax` run on the channel. */
  private promote(peerId: string): void {
    let running = this.activeOut(peerId).length;
    for (const t of this.items.values()) {
      if (running >= DCFileOutgoingPerPeerMax) return;
      if (t.dir === 'send' && t.peerId === peerId && t.status === 'queued') {
        t.status = 'transferring';
        this.sample(t);
        this.publish(t, true);
        running++;
      }
    }
    if (running > 0 && !this.pumping.has(peerId)) void this.pumpPeer(peerId);
  }

  private fill(t: Out): void {
    while (t.reads.length < PREFETCH_CHUNKS && t.readSeq < t.totalChunks) {
      const seq = t.readSeq++;
      const start = seq * t.chunk;
      const end = Math.min(t.size, start + t.chunk);
      let promise: Promise<ArrayBuffer | null>;
      try {
        promise = t.source.slice(start, end).arrayBuffer().then(
          (ab) => (ab.byteLength === end - start ? ab : null),
          () => null,
        );
      } catch {
        promise = Promise.resolve(null);
      }
      t.reads.push({ seq, promise });
    }
  }

  /**
   * One loop per peer channel: round robin, one frame per active transfer, each frame handed to the channel only while its buffer
   * has room below the 8 MiB high-water mark; otherwise it waits for `bufferedamountlow` (event driven, 30 s stall timeout).
   */
  private async pumpPeer(peerId: string): Promise<void> {
    if (this.pumping.has(peerId)) return;
    this.pumping.add(peerId);
    let turn = 0;
    let frames = 0;
    try {
      for (;;) {
        if (this.isGone()) return;
        this.promote(peerId);
        const active = this.activeOut(peerId);
        if (active.length === 0 || !this.tp.isOpen(peerId, 'file')) return;
        const frameMax = this.tp.fileFrameBytes(peerId) ?? DCFileDefaultFrameBytes;
        if (this.tp.bufferedAmount(peerId, 'file') + frameMax > HIGH_WATER_BYTES) {
          const verdict = await this.waitDrained(peerId);
          if (verdict === 'idle') continue;
          if (verdict === 'stalled') {
            for (const t of this.activeOut(peerId)) this.stall(t);
            return;
          }
          if (verdict === 'closed') return;
          continue;
        }
        const t = active[turn++ % active.length] as Out;
        this.fill(t);
        const read = t.reads.shift();
        if (read === undefined) {
          // nothing left to read although not finished: cannot happen unless the cursor is inconsistent
          this.finishLive(t, 'failed', 'internal');
          continue;
        }
        const data = await read.promise;
        if (this.isGone() || !this.is(t, 'transferring')) continue; // cancelled mid-read: the buffer is dropped
        if (data === null) {
          this.cancelOut(t, 'source_lost');
          this.finishLive(t, 'failed', 'source_lost');
          continue;
        }
        if (read.seq !== t.nextSeq) {
          this.finishLive(t, 'failed', 'internal');
          continue;
        }
        this.fill(t);
        const last = read.seq === t.totalChunks - 1;
        let frame: ArrayBuffer;
        try {
          frame = encodeDataFrame(t.id, read.seq, last, new Uint8Array(data));
        } catch {
          this.cancelOut(t, 'invalid');
          this.finishLive(t, 'failed', 'internal');
          continue;
        }
        try {
          await this.tp.sendFileFrame(peerId, frame);
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === 'closed' || code === 'not_open' || code === 'unknown_peer') return; // the close event pauses the transfers
          if (this.is(t, 'transferring')) {
            if (code === 'stalled') this.stall(t);
            else {
              this.cancelOut(t, 'send_failed');
              this.finishLive(t, 'failed', 'send_failed');
            }
          }
          continue;
        }
        if (!this.is(t, 'transferring')) continue;
        t.nextSeq = read.seq + 1;
        this.progress(t, Math.min(t.size, t.nextSeq * t.chunk));
        if (last) {
          t.status = 'finishing';
          this.publish(t, true);
          void this.finishSending(t);
        }
        if (++frames % YIELD_EVERY_FRAMES === 0) await this.yieldTurn();
      }
    } catch (e) {
      // never an unhandled rejection: whatever broke ends the running transfers of this peer
      this.log?.warn('FileTransfer: send loop failed', e);
      for (const t of this.activeOut(peerId)) this.finishLive(t, 'failed', 'internal');
    } finally {
      this.pumping.delete(peerId);
      // work that arrived while the loop was winding down
      if (!this.isGone() && this.activeOut(peerId).length > 0 && this.tp.isOpen(peerId, 'file') && !this.pumping.has(peerId)) {
        queueMicrotask(() => {
          if (!this.isGone()) void this.pumpPeer(peerId);
        });
      }
    }
  }

  private waitDrained(peerId: string): Promise<'drained' | 'stalled' | 'closed' | 'idle'> {
    return new Promise((resolve) => {
      let settled = false;
      const abort = new AbortController();
      const end = (verdict: 'drained' | 'stalled' | 'closed' | 'idle'): void => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        abort.abort(); // the mux drops its waiter now, not at the next drain
        if (this.drainWaits.get(peerId) === cancel) this.drainWaits.delete(peerId);
        resolve(verdict);
      };
      const cancel = (): void => {
        end('idle');
      };
      const timer = this.clock.setTimeout(() => {
        end('stalled');
      }, STALL_TIMEOUT_MS);
      this.drainWaits.set(peerId, cancel);
      this.tp.whenDrained(peerId, 'file', abort.signal).then(
        () => {
          end('drained');
        },
        () => {
          end('closed');
        },
      );
    });
  }

  /** Releases the stall timer of the send loop when no transfer of `peerId` is running any more. */
  private idleCheck(peerId: string): void {
    if (this.activeOut(peerId).length === 0) this.drainWaits.get(peerId)?.();
  }

  private stall(t: Out): void {
    this.cancelOut(t, 'stalled');
    this.finishLive(t, 'failed', 'stalled');
  }

  /** After the last frame was queued: `file.done` (with the digest when promised), then wait for the receiver's verdict. */
  private async finishSending(t: Out): Promise<void> {
    if (t.status === 'queued' || t.status === 'transferring') {
      t.status = 'finishing';
      this.publish(t, true);
    }
    const epoch = t.epoch;
    let digest: string | undefined;
    if (t.sha256) {
      this.startHash(t);
      const job = t.hash;
      const hex = job === null ? null : await job.promise;
      if (this.isGone() || !this.is(t, 'finishing') || t.epoch !== epoch) return;
      if (hex === null) {
        this.cancelOut(t, 'source_lost');
        this.finishLive(t, 'failed', 'source_lost');
        return;
      }
      digest = hex;
    }
    t.doneSent = true;
    const sent = await this.ctl(t.peerId, {
      t: 'file.done',
      transferId: t.id,
      totalBytes: t.size,
      chunks: t.totalChunks,
      ...(digest !== undefined ? { sha256: digest } : {}),
    });
    if (this.isGone() || !this.is(t, 'finishing') || t.epoch !== epoch) return;
    if (!sent) {
      this.pause(t);
      return;
    }
    if (t.ackTimer !== undefined) this.clock.clearTimeout(t.ackTimer);
    t.ackTimer = this.clock.setTimeout(() => {
      t.ackTimer = undefined;
      if (t.status === 'finishing') this.finishLive(t, 'failed', 'no_ack');
    }, ACK_TIMEOUT_MS);
  }

  private async resendDone(t: Out): Promise<void> {
    t.status = 'finishing';
    this.clear(t, 'discard');
    this.publish(t, true);
    t.doneSent = false;
    await this.finishSending(t);
  }

  // ---- SHA-256 pass (sender) --------------------------------------------------------------------------------------

  private startHash(t: Out): void {
    if (t.hash !== null) return;
    let job = this.hashJobs.get(t.source);
    if (job === undefined || job.aborted) {
      const created: HashJob = { promise: Promise.resolve(null), refs: 0, aborted: false };
      created.promise = this.hashPass(t.source, created);
      this.hashJobs.set(t.source, created);
      job = created;
    }
    job.refs++;
    t.hash = job;
  }
  private releaseHash(t: Out): void {
    const job = t.hash;
    t.hash = null;
    if (job === null) return;
    job.refs--;
    if (job.refs <= 0) job.aborted = true;
  }
  /** Sequential pass in `HASH_READ_BYTES` reads: O(1) memory whatever the file size. `null` when the source cannot be read. */
  private async hashPass(source: FileSource, job: HashJob): Promise<string | null> {
    const hasher = new Sha256();
    try {
      for (let at = 0; at < source.size; at += HASH_READ_BYTES) {
        if (job.aborted || this.isGone()) return null;
        const end = Math.min(source.size, at + HASH_READ_BYTES);
        const ab = await source.slice(at, end).arrayBuffer();
        if (ab.byteLength !== end - at) return null;
        hasher.update(new Uint8Array(ab));
      }
    } catch {
      return null;
    }
    return hasher.digestHex();
  }

  // ---- inbound control: receiver side ---------------------------------------------------------------------------

  private pendingOffers(peerId?: string): number {
    let n = 0;
    for (const t of this.items.values()) {
      if (t.dir === 'receive' && (t.status === 'offered' || t.status === 'announced') && (peerId === undefined || t.peerId === peerId)) n++;
    }
    return n;
  }
  private liveIncoming(peerId: string): number {
    let n = 0;
    for (const t of this.items.values()) if (t.dir === 'receive' && t.peerId === peerId && !isTerminalStatus(t.status)) n++;
    return n;
  }
  private hasRoomForOffer(peerId: string): boolean {
    return this.pendingOffers(peerId) < MAX_PENDING_OFFERS_PER_PEER && this.pendingOffers() < MAX_PENDING_OFFERS_TOTAL && this.liveIncoming(peerId) < DCFileIncomingPerPeerMax;
  }

  private onOffer(peerId: string, m: FileMessage<'file.offer'>): void {
    if (this.isGone()) return;
    const known = this.items.get(m.transferId);
    if (known !== undefined) {
      // only the signaling announcement of the same peer may be completed by its DataChannel offer; anything else is a duplicate
      if (known.dir !== 'receive' || known.peerId !== peerId || known.status !== 'announced') return;
      if (m.size > this.getMaxBytes()) {
        this.finishLive(known, 'rejected', 'too_large');
        this.sendReject(known, 'too_large');
        return;
      }
      known.name = sanitizeFileName(m.name);
      known.size = m.size;
      known.mime = sanitizeMime(m.mime);
      known.chunk = m.chunkBytes;
      known.sha256 = m.sha256;
      known.private = m.private;
      known.via = 'channel';
      known.status = 'offered';
      this.armExpiry(known);
      this.publish(known, true);
      return;
    }
    const stub = { transferId: m.transferId };
    if (!this.isEnabled()) {
      void this.ctl(peerId, { t: 'file.reject', ...stub, reason: 'declined' });
      return;
    }
    if (m.size > this.getMaxBytes()) {
      void this.ctl(peerId, { t: 'file.reject', ...stub, reason: 'too_large' });
      return;
    }
    if (!this.hasRoomForOffer(peerId)) {
      void this.ctl(peerId, { t: 'file.reject', ...stub, reason: 'busy' });
      return;
    }
    const t = this.newIn(m.transferId, peerId, m.name, m.size, sanitizeMime(m.mime), m.chunkBytes, m.sha256, m.private, 'offered', 'channel');
    this.armExpiry(t);
    this.publish(t, true);
  }

  private onDone(peerId: string, m: FileMessage<'file.done'>): void {
    const t = this.inOf(peerId, m.transferId);
    if (t === null) return;
    if (t.status === 'completed' || (t.status === 'failed' && t.ack !== null)) {
      this.resendAck(t);
      return;
    }
    if (t.status !== 'transferring' && t.status !== 'paused' && t.status !== 'finishing') return; // not accepted yet: ignored
    if (t.done !== null) return;
    if (m.totalBytes !== t.size || m.chunks !== Math.ceil(t.size / t.chunk)) {
      this.failIn(t, 'size_mismatch', true);
      return;
    }
    t.done = m.sha256 !== undefined ? { totalBytes: m.totalBytes, chunks: m.chunks, sha256: m.sha256 } : { totalBytes: m.totalBytes, chunks: m.chunks };
    this.tryFinalize(t);
  }

  // ---- inbound data -----------------------------------------------------------------------------------------------

  private onFrame(peerId: string, buf: ArrayBuffer): void {
    if (this.isGone()) return;
    const f = decodeDataFrame(buf);
    if (f === null) return;
    const t = this.items.get(f.transferId);
    if (t?.dir !== 'receive' || t.peerId !== peerId) return; // unknown id, another peer's transfer, or ours as sender
    switch (t.status) {
      case 'transferring':
        this.consume(t, f);
        return;
      case 'offered':
      case 'announced':
      case 'accepting':
      case 'paused':
      case 'finishing':
        // data for a transfer that was not accepted (or that already has every byte): hostile or broken
        this.failIn(t, 'unexpected_data', true);
        return;
      default:
        return; // after cancel/done the frames in flight are dropped (7.3 step 6)
    }
  }

  private consume(t: In, f: NonNullable<ReturnType<typeof decodeDataFrame>>): void {
    const len = f.payload.byteLength;
    const remaining = t.size - t.received;
    if (f.seq !== t.expectedSeq) {
      this.failIn(t, 'corrupt', true);
      return;
    }
    if (len === 0 || f.reservedFlags !== 0) {
      this.failIn(t, 'corrupt', true);
      return;
    }
    if (len > remaining) {
      this.failIn(t, 'oversize', true); // never written: nothing past `size` reaches the sink
      return;
    }
    if (f.last !== (len === remaining) || (len !== t.chunk && len !== remaining)) {
      this.failIn(t, 'corrupt', true);
      return;
    }
    if (t.pendingWrite + len > MAX_PENDING_WRITE_BYTES) {
      this.failIn(t, 'receiver_slow', true);
      return;
    }
    const sink = t.sink;
    if (sink === null) {
      this.failIn(t, 'internal', true);
      return;
    }
    const offset = t.received;
    t.hasher?.update(f.payload);
    t.expectedSeq++;
    t.received += len;
    t.pendingWrite += len;
    // the copy is released as soon as the sink has taken it; the chain keeps order and surfaces the first failure
    t.writes = t.writes.then(
      () => sink.write(offset, f.payload),
    ).then(
      () => {
        t.pendingWrite = Math.max(0, t.pendingWrite - len);
      },
      (e: unknown) => {
        this.log?.warn('FileTransfer: write failed', e);
        t.pendingWrite = Math.max(0, t.pendingWrite - len);
        this.failIn(t, 'write_failed', true);
      },
    );
    this.progress(t, t.received);
    if (t.received < t.size) this.armWatch(t, STALL_TIMEOUT_MS);
    else this.clear(t, 'discard'); // every byte is in: `file.done` is awaited by its own timer
    if (t.received - t.lastReported >= PROGRESS_EVERY_BYTES) {
      t.lastReported = t.received;
      void this.ctl(t.peerId, { t: 'file.progress', transferId: t.id, receivedBytes: t.received });
    }
    if (t.received === t.size) {
      t.status = 'finishing';
      this.publish(t, true);
      if (t.done === null) {
        t.doneTimer = this.clock.setTimeout(() => {
          t.doneTimer = undefined;
          if (t.status === 'finishing' && t.done === null) this.failIn(t, 'stalled', true);
        }, DONE_TIMEOUT_MS);
      }
      this.tryFinalize(t);
    }
  }

  private failIn(t: In, reason: string, tell: boolean): void {
    if (isTerminalStatus(t.status)) return;
    if (tell) this.cancelOut(t, reason);
    this.finishLive(t, 'failed', reason);
  }

  /** Every byte is in AND `file.done` arrived (whichever came last): verify, commit, acknowledge. */
  private tryFinalize(t: In): void {
    if (t.finalizing || t.done === null || t.received !== t.size || t.status !== 'finishing') return;
    t.finalizing = true;
    if (t.doneTimer !== undefined) this.clock.clearTimeout(t.doneTimer);
    t.doneTimer = undefined;
    void this.finalize(t);
  }

  private async finalize(t: In): Promise<void> {
    const sink = t.sink;
    const done = t.done;
    if (sink === null || done === null) return;
    await t.writes; // a failed write already ended the transfer
    if (this.isGone() || !this.is(t, 'finishing')) return;
    let match: boolean | undefined;
    if (t.sha256) {
      const digest = t.hasher?.digestHex();
      match = digest !== undefined && done.sha256 !== undefined && digest === done.sha256;
      if (!match) {
        t.ack = { ok: false, sha256Match: false };
        this.finishLive(t, 'failed', 'hash_mismatch');
        this.resendAck(t);
        return;
      }
    }
    let blob: Blob | null;
    try {
      blob = await sink.finish();
    } catch (e) {
      this.log?.warn('FileTransfer: finishing the file failed', e);
      if (this.isGone() || !this.is(t, 'finishing')) return;
      t.ack = { ok: false };
      this.finishLive(t, 'failed', 'write_failed');
      this.resendAck(t);
      return;
    }
    if (this.isGone() || !this.is(t, 'finishing')) return;
    if (blob !== null && blob.size !== t.size) {
      t.ack = { ok: false };
      this.finishLive(t, 'failed', 'size_mismatch');
      this.resendAck(t);
      return;
    }
    t.sink = null;
    t.hasher = null;
    t.blob = blob;
    t.verified = t.sha256 ? true : null;
    t.ack = match === undefined ? { ok: true } : { ok: true, sha256Match: match };
    t.bytes = t.size;
    this.finishLive(t, 'completed', null);
    this.resendAck(t);
  }

  private resendAck(t: In): void {
    if (t.ack === null || t.ackResends >= MAX_ACK_RESENDS + 1) return;
    t.ackResends++;
    void this.ctl(t.peerId, { t: 'file.ack', transferId: t.id, ok: t.ack.ok, ...(t.ack.sha256Match !== undefined ? { sha256Match: t.ack.sha256Match } : {}) });
  }
}

/**
 * The shared editor's engine (no React, no TipTap): two Yjs documents synced by two `DataChannelYProvider`s on the same
 * transport.
 *
 *  - `content` (docId `editor`): the rich text (`XmlFragment` "default", what TipTap's Collaboration binds to) and the
 *    awareness of the cursors. A step 2 / update from a peer is applied unless the editor is locked and the channel
 *    owner is not a presenter.
 *  - `meta` (docId `editor-meta`): a `Y.Map` named `meta` with `locked` / `openForAll`. Only presenters (per `isPresenter`,
 *    i.e. `peersStore`) may write it: the provider of that document applies frames from presenter channels only. The
 *    check is on the channel owner, never on a field of the payload.
 *
 * Trust model, what a serverless mesh can and cannot guarantee (documented on purpose):
 *  - Each peer enforces the lock for itself: it refuses non-presenter content frames and presenter-only meta frames.
 *    A peer that is modified (or simply stale) can still edit its own copy and send the edit; honest peers drop it,
 *    but there is no authority that can undo what a hostile peer shows on its own screen.
 *  - "Presenter" is whatever `peersStore` says, i.e. what the signaling server attested. The DataChannel owner is
 *    authenticated by DTLS; when `fpAuth` is active the fingerprints are bound to the room key.
 *  - Lock state lives only where a presenter keeps it: a late joiner learns it from the first presenter channel.
 *    Until the state is KNOWN (a `meta` sync from a presenter, a `editor.lock` of a presenter, or a lock already
 *    recorded at start) and while a presenter is in the room, content from non-presenters is held, not applied
 *    (bounded buffer); it is released when the state becomes known, or after `META_WAIT_MS` (what we know applies).
 *    If NO presenter is in the room there is nothing to wait for: a lock set earlier is not verifiable, content of
 *    non-presenters is accepted, and the panel says so (`lockUnverified`). While locked, a late joiner gets content
 *    only from presenters.
 *  - A refused edit made while the lock was being set stays in the author's copy (CRDT: no rollback); on unlock a
 *    new sync step 1 reconciles both sides.
 *  - The document is bounded (4 MiB, rate-limited per peer); a peer can still waste that budget, not more.
 */
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { DataChannelYProvider, type ProviderStats, type YProviderTransport } from './DataChannelYProvider';
import { peerColor } from './awarenessGuard';
import { REAL_CLOCK, type SessionClock } from '../../webrtc/PeerSession';

export const CONTENT_DOC_ID = 'editor';
export const META_DOC_ID = 'editor-meta';
export const FRAGMENT_NAME = 'default';
export const META_MAP_NAME = 'meta';
const META_MAX_DOC_BYTES = 16 * 1024;
/** How long content of non-presenters waits for the lock state when a presenter is in the room. */
export const META_WAIT_MS = 3000;
/** How long the "your change was too large" notice stays. */
const REJECT_NOTICE_MS = 8000;

export interface EditorSignals {
  onOpen(fn: (peerId: string) => void): () => void;
  onLock(fn: (peerId: string, locked: boolean) => void): () => void;
  sendOpen: () => void;
  sendLock: (locked: boolean) => void;
}

export interface EditorState {
  locked: boolean;
  openForAll: boolean;
  /** The local user may type (not locked, or a presenter). */
  editable: boolean;
  /** The document is over its size limit: changes of non-presenters are refused. */
  limitReached: boolean;
  /** A local change was too large to send and was undone. */
  localRejected: boolean;
  /** Others are here, no presenter is, and no lock state ever arrived: a lock cannot be verified. */
  lockUnverified: boolean;
  /** A participant's copy is too large to send to us: we may be missing the document. */
  peerOverflow: boolean;
  /** A lock arrived after content of non-presenters had already been applied (the wait for it timed out). */
  lockLate: boolean;
}

export interface EditorSessionOptions {
  /** `null` = inert (the editor works locally, nothing is sent). */
  transport: YProviderTransport | null;
  signals?: EditorSignals | null;
  isPresenter: (peerId: string) => boolean;
  isLocalPresenter: () => boolean;
  nameOf?(peerId: string): string | undefined;
  clock?: SessionClock;
  /** A presenter asked everybody to open the editor (`editor.open`, or `openForAll` in `meta`). */
  onOpenRequested?(): void;
  /** Is a presenter (other than the local user) in the room? Decides whether content waits for the lock state. */
  hasPresenter?: () => boolean;
  /** Lock / open-for-all already received as `editor.lock` / `editor.open` before the session existed. */
  initialLocked?: boolean;
  initialOpenForAll?: boolean;
}

export class EditorSession {
  readonly content = new Y.Doc();
  readonly metaDoc = new Y.Doc();
  readonly awareness = new Awareness(this.content);
  readonly fragment = this.content.getXmlFragment(FRAGMENT_NAME);
  private readonly meta = this.metaDoc.getMap<unknown>(META_MAP_NAME);
  private readonly contentProvider: DataChannelYProvider | null;
  private readonly metaProvider: DataChannelYProvider | null;
  private readonly subs = new Set<(s: EditorState) => void>();
  private readonly offs: (() => void)[] = [];
  private locked = false;
  private openAll = false;
  private destroyed = false;
  private metaKnown: boolean;
  private waitExpired = false;
  private waitTimer: unknown;
  private rejected = false;
  private appliedUnverified = false;
  private lockLate = false;
  private peerOverflow = false;
  private rejectTimer: unknown;
  private snapshot: EditorState | null = null;

  constructor(private readonly o: EditorSessionOptions) {
    this.locked = o.initialLocked === true;
    this.openAll = o.initialOpenForAll === true;
    this.metaKnown = this.locked;
    const metaObserver = (): void => {
      this.applyLock(this.meta.get('locked') === true);
      const openAll = this.meta.get('openForAll') === true;
      if (openAll && !this.openAll) o.onOpenRequested?.();
      this.openAll = openAll;
      this.emit();
    };
    this.meta.observe(metaObserver);
    this.offs.push(() => {
      this.meta.unobserve(metaObserver);
    });

    const tr = o.transport;
    if (tr === null) {
      this.contentProvider = null;
      this.metaProvider = null;
    } else {
      this.contentProvider = new DataChannelYProvider({
        doc: this.content,
        docId: CONTENT_DOC_ID,
        transport: tr,
        awareness: this.awareness,
        canWrite: (peerId) => {
          if (o.isPresenter(peerId)) return true;
          if (this.locked) return false;
          const unknown = !this.metaKnown && !o.isLocalPresenter() && (o.hasPresenter?.() ?? false);
          if (unknown && !this.waitExpired) return 'defer';
          if (unknown) this.appliedUnverified = true; // the wait timed out: applied without knowing the lock
          return true;
        },
        isPrivileged: (peerId) => o.isPresenter(peerId),
        undoScope: [this.fragment],
        nameOf: (peerId) => o.nameOf?.(peerId),
        ...(o.clock ? { clock: o.clock } : {}),
        onLimitChange: () => {
          this.emit();
        },
        onPeerOverflowChange: (any) => {
          this.peerOverflow = any;
          this.emit();
        },
        onLocalRejected: () => {
          this.rejected = true;
          (o.clock ?? REAL_CLOCK).clearTimeout(this.rejectTimer);
          this.rejectTimer = (o.clock ?? REAL_CLOCK).setTimeout(() => {
            this.rejected = false;
            this.emit();
          }, REJECT_NOTICE_MS);
          this.emit();
        },
      });
      this.metaProvider = new DataChannelYProvider({
        doc: this.metaDoc,
        docId: META_DOC_ID,
        transport: tr,
        canWrite: (peerId) => o.isPresenter(peerId),
        maxDocBytes: META_MAX_DOC_BYTES,
        ...(o.clock ? { clock: o.clock } : {}),
        onApplied: () => {
          this.markKnown();
        },
      });
      if (!this.metaKnown) {
        const clock = o.clock ?? REAL_CLOCK;
        this.waitTimer = clock.setTimeout(() => {
          this.waitTimer = undefined;
          this.waitExpired = true;
          this.contentProvider?.releaseDeferred();
          this.emit();
        }, META_WAIT_MS);
      }
    }
    const sig = o.signals;
    if (sig) {
      this.offs.push(
        sig.onOpen((peerId) => {
          if (o.isPresenter(peerId)) o.onOpenRequested?.();
        }),
        sig.onLock((peerId, locked) => {
          if (!o.isPresenter(peerId)) return;
          this.applyLock(locked);
          this.markKnown();
          this.emit();
        }),
      );
    }
  }

  /** Stable between changes (the same object until a field changes), so it can feed `useSyncExternalStore`. */
  get state(): EditorState {
    const next: EditorState = {
      locked: this.locked,
      openForAll: this.openAll,
      editable: !this.locked || this.o.isLocalPresenter(),
      limitReached: this.contentProvider?.limitReached ?? false,
      localRejected: this.rejected,
      lockLate: this.lockLate,
      peerOverflow: this.peerOverflow,
      lockUnverified: !this.metaKnown && !this.presenterPresent() && (this.o.transport?.openPeers().length ?? 0) > 0,
    };
    const prev = this.snapshot;
    if (prev && prev.locked === next.locked && prev.openForAll === next.openForAll && prev.editable === next.editable && prev.limitReached === next.limitReached && prev.localRejected === next.localRejected && prev.lockUnverified === next.lockUnverified && prev.lockLate === next.lockLate && prev.peerOverflow === next.peerOverflow) return prev;
    this.snapshot = next;
    return next;
  }

  get stats(): { content: Readonly<ProviderStats> | null; meta: Readonly<ProviderStats> | null } {
    return { content: this.contentProvider?.stats ?? null, meta: this.metaProvider?.stats ?? null };
  }

  subscribe(fn: (s: EditorState) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  /** Re-evaluates `editable` after the roles changed (promotion / demotion of the local peer). */
  refresh(): void {
    this.emit();
  }

  /** Presenter only. Returns false when the local peer may not do it. */
  setLocked(locked: boolean): boolean {
    if (this.destroyed || !this.o.isLocalPresenter()) return false;
    this.metaDoc.transact(() => {
      this.meta.set('locked', locked);
    });
    this.o.signals?.sendLock(locked);
    return true;
  }

  /** Presenter only: asks every participant to open the editor. */
  openForEveryone(): boolean {
    if (this.destroyed || !this.o.isLocalPresenter()) return false;
    this.metaDoc.transact(() => {
      this.meta.set('openForAll', true);
    });
    this.o.signals?.sendOpen();
    return true;
  }

  /** Empties the document (refused when the local user cannot edit). */
  clear(): boolean {
    if (this.destroyed || !this.state.editable) return false;
    this.content.transact(() => {
      this.fragment.delete(0, this.fragment.length);
    });
    return true;
  }

  /** The local identity shown on the cursor: name from the attested roster, colour derived from the peer id. */
  setLocalUser(peerId: string, name: string): void {
    if (this.destroyed) return;
    const prev = this.awareness.getLocalState();
    this.awareness.setLocalState({ ...(prev ?? {}), user: { name, color: peerColor(peerId) } });
  }

  /** Items the content provider's undo manager holds: 0 after a refused change. */
  get undoDepth(): number {
    return this.contentProvider?.undoDepth ?? 0;
  }

  /** Other participants whose editor is running (their awareness is here): 0 means nobody else holds the document. */
  remoteEditors(): number {
    let n = 0;
    for (const id of this.awareness.getStates().keys()) if (id !== this.awareness.clientID) n++;
    return n;
  }

  /** `room.peer.left`. */
  peerLeft(peerId: string): void {
    this.contentProvider?.peerGone(peerId);
    this.metaProvider?.peerGone(peerId);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const clock = this.o.clock ?? REAL_CLOCK;
    if (this.waitTimer !== undefined) clock.clearTimeout(this.waitTimer);
    clock.clearTimeout(this.rejectTimer);
    // tell the peers we are gone before the provider stops listening
    this.awareness.setLocalState(null);
    this.contentProvider?.destroy();
    this.metaProvider?.destroy();
    for (const off of this.offs.splice(0)) off();
    this.awareness.destroy();
    this.content.destroy();
    this.metaDoc.destroy();
    this.subs.clear();
  }

  private presenterPresent(): boolean {
    return this.o.hasPresenter?.() ?? false;
  }

  /** The lock state is known now: release what waited for it. */
  private markKnown(): void {
    if (this.metaKnown && this.waitTimer === undefined) return;
    this.metaKnown = true;
    if (this.locked && this.appliedUnverified) this.lockLate = true;
    if (this.waitTimer !== undefined) (this.o.clock ?? REAL_CLOCK).clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    this.contentProvider?.releaseDeferred();
    this.emit();
  }

  private applyLock(next: boolean): void {
    const was = this.locked;
    this.locked = next;
    if (was && !next) this.contentProvider?.resync();
  }

  private emit(): void {
    if (this.destroyed) return;
    const s = this.state;
    for (const fn of [...this.subs]) fn(s);
  }
}

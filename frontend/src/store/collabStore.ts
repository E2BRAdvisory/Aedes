import { createStore, useStore } from 'zustand';

import type { TransferDirection, TransferState } from '../core/events/EventBus';
import type { AnnotateInbound } from '../core/collab/annotations/types'; // P5-T08
import { EPHEMERAL_TYPES } from './annotateTypes'; // P5-T08
import type { CaptionCapture, CaptionConsent } from '../core/speech/captions'; // P5-T13
import type { VoiceView } from '../core/speech/voiceCommands'; // P5-T14
import type { CaptionEngine, PollView, WbMeta } from '../core/signaling/protocol.gen';

export type PlayerKind = 'youtube' | 'video' | 'audio';
/** `room`: the room player (state of the room, `room.joined.player`); `private`: shared with this peer only (no room state). */
export type PlayerScope = 'room' | 'private';
export const CAPTION_MAX_LINES = 200;

export interface CaptionLine {
  peerId: string;
  text: string;
  final: boolean;
  lang: string | null;
  at: number;
  /** The author's display name when the line arrived (P5-T13): the transcript keeps it after the peer has left. Absent for the local user. */
  name?: string;
}

export interface TransferView {
  transferId: string;
  peerId: string;
  direction: TransferDirection;
  name: string;
  size: number;
  bytes: number;
  state: TransferState;
}

/** State of the board model (P5-T05): `idle` until a join, `loading` while a snapshot is awaited, `error` after a failed request. */
export type WhiteboardSyncState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * The live captions slice (P5-T13). `running`/`lang` are the room's caption state; `engine`...`consents` mirror the
 * controller (core/speech/captions.ts); `pinned`/`maximized`/`startOpen` are UI state of the caption box and its start dialog.
 */
export interface CaptionsSlice {
  running: boolean;
  lang: string | null;
  lines: CaptionLine[];
  engine: CaptionEngine | null;
  requestedBy: string | null;
  /** Answer of the local user to the room's request: `pending` shows the consent dialog. */
  consent: CaptionConsent;
  /** The local capture. */
  capture: CaptionCapture;
  captureLang: string | null;
  /** Answers received by the requester, peer id -> accepted. */
  consents: Readonly<Record<string, boolean>>;
  pinned: boolean;
  maximized: boolean;
  startOpen: boolean;
}

export interface CollabState {
  whiteboard: {
    open: boolean;
    locked: boolean;
    participantNames: boolean;
    /** Room version of the board as the model (core/collab/whiteboard) has applied it. */
    version: number;
    /** Objects on the board as shown (opaque ones included). */
    objectCount: number;
    bg: string | null;
    sync: WhiteboardSyncState;
    /** Objects that exist but cannot be shown (sealed without a key, refused by the rules, dropped by the codec). */
    unreadable: number;
  };
  editor: { open: boolean; locked: boolean; openForAll: boolean };
  annotate: {
    active: boolean;
    disabledFor: string[];
    ownerPeerId: string | null;
    /** P5-T08: facts that arrived while nobody consumed them (see `feedAnnotate`), in arrival order. */
    pending: readonly AnnotateInbound[];
    /** P5-T08: stored operations the buffer had to drop (over `ANNOTATE_BUFFER_MAX` for one screen). */
    pendingLost: number;
  };
  polls: PollView[];
  player: { open: boolean; url: string | null; kind: PlayerKind | null; openedBy: string | null; scope: PlayerScope };
  captions: CaptionsSlice;
  /** P5-T14: the voice commands of this user (core/speech/voiceCommands.ts mirrors its view here). */
  voice: VoiceView;
  files: { transfers: ReadonlyMap<string, TransferView> };

  applyWbMeta(meta: WbMeta): void;
  /** The object model lives in core/collab/whiteboard; the store only mirrors what the UI reads (version, count, sync state). */
  setWbSync(patch: Partial<Pick<CollabState['whiteboard'], 'sync' | 'version' | 'objectCount' | 'unreadable'>>): void;
  applyWbAction(patch: Partial<CollabState['whiteboard']>): void;
  setEditor(patch: Partial<CollabState['editor']>): void;
  setAnnotate(patch: Partial<CollabState['annotate']>): void;
  /**
   * P5-T08: every annotation fact of the room (validated frame, replay of `room.joined`, end of a screen, departure of a peer).
   * With a consumer attached it goes straight to it; without one it waits in `annotate.pending` (bounded) and `attachAnnotate`
   * hands it over, in order, when the consumer comes.
   */
  feedAnnotate(ev: AnnotateInbound): void;
  /** P5-T08: registers the consumer (the annotation session); drains the buffer into it first. Returns the detach function. */
  attachAnnotate(sink: (ev: AnnotateInbound) => void, now?: number): () => void;
  setPolls(polls: PollView[]): void;
  upsertPoll(poll: PollView): void;
  removePoll(pollId: string): void;
  setPlayer(url: string | null, openedBy?: string | null, scope?: PlayerScope): void;
  setCaptionsState(patch: Partial<CollabState['captions']>): void;
  addCaption(line: CaptionLine): void;
  /** Empties the caption box (the lines only). */
  clearCaptionLines(): void;
  /** Back to the initial caption state (leaving the room, disposing the controller). */
  resetCaptions(): void;
  /** P5-T14: the controller publishes its whole view. */
  setVoiceView(view: VoiceView): void;
  /** P5-T14: back to the initial (off) voice state: leaving the room, disposing the controller. */
  resetVoice(): void;
  updateTransfer(t: TransferView): void;
  removeTransfer(transferId: string): void;
  /** Drops transfers that involve a peer that left (their DataChannel is gone). */
  failTransfersOf(peerId: string): void;
  reset(): void;
}

function initialCaptions(): CaptionsSlice {
  return {
    running: false,
    lang: null,
    lines: [],
    engine: null,
    requestedBy: null,
    consent: 'none',
    capture: 'off',
    captureLang: null,
    consents: {},
    pinned: false,
    maximized: false,
    startOpen: false,
  };
}

function initialVoice(): VoiceView {
  return { enabled: false, lang: 'en', status: 'off', error: null, engineLang: null, overridden: false, errorLang: null, banner: null, leavePending: false };
}

const initial = () => ({
  whiteboard: {
    open: false,
    locked: false,
    participantNames: false,
    version: 0,
    objectCount: 0,
    bg: null as string | null,
    sync: 'idle' as WhiteboardSyncState,
    unreadable: 0,
  },
  editor: { open: false, locked: false, openForAll: false },
  annotate: { active: false, disabledFor: [] as string[], ownerPeerId: null as string | null, pending: [] as readonly AnnotateInbound[], pendingLost: 0 },
  polls: [] as PollView[],
  player: { open: false, url: null as string | null, kind: null as PlayerKind | null, openedBy: null as string | null, scope: 'room' as PlayerScope },
  captions: initialCaptions(),
  voice: initialVoice(),
  files: { transfers: new Map<string, TransferView>() as ReadonlyMap<string, TransferView> },
});

/** Classifies a (server-validated) player URL for the UI; unknown shapes are treated as video. */
export function playerKindOf(url: string): PlayerKind {
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$|^youtu\.be$/.test(u.hostname)) return 'youtube';
    if (/\.(mp3|wav|flac|m4a|aac|oga)$/i.test(u.pathname)) return 'audio';
  } catch {
    /* fall through */
  }
  return 'video';
}

// ---- P5-T08: the buffer of annotation facts --------------------------------------------------------------------------------
/** The most facts kept per screen while nobody consumes them (02 section 5.11: "<= 500 messages / 10 s per owner"). */
export const ANNOTATE_BUFFER_MAX = 500;
/** Live facts (strokes, laser, drafts) older than this are worthless and are dropped from the buffer. */
export const ANNOTATE_BUFFER_TTL_MS = 10_000;

let annotateSink: ((ev: AnnotateInbound) => void) | null = null;

const isEphemeral = (ev: AnnotateInbound): boolean => ev.kind === 'frame' && EPHEMERAL_TYPES.includes(ev.type);
const screenOf = (ev: AnnotateInbound): string | null => (ev.kind === 'frame' ? ev.payload.screenOwnerId : ev.kind === 'screen_stopped' ? ev.owner : ev.kind === 'peer_left' ? ev.peerId : null);

/** `pending` after `ev` arrived at time `ev.at`: stale live facts gone, a replay or a screen end voids what it supersedes, per-screen cap. */
function buffered(pending: readonly AnnotateInbound[], ev: AnnotateInbound): { pending: AnnotateInbound[]; lost: number } {
  let list = ev.kind === 'replay' ? [] : pending.filter((p) => !(isEphemeral(p) && p.at < ev.at - ANNOTATE_BUFFER_TTL_MS));
  // the end of a screen voids everything that was said about it before
  if (ev.kind === 'screen_stopped' || ev.kind === 'peer_left') list = list.filter((p) => p.kind === 'replay' || screenOf(p) !== screenOf(ev));
  list.push(ev);
  let lost = 0;
  if (ev.kind === 'screen_stopped' || ev.kind === 'peer_left') {
    // the ends of screens and the departures are bounded too (one entry per peer that left, until a consumer attaches)
    const marks = list.filter((p) => p.kind === 'screen_stopped' || p.kind === 'peer_left');
    for (const m of marks.slice(0, Math.max(0, marks.length - ANNOTATE_BUFFER_MAX))) {
      list.splice(list.indexOf(m), 1);
      lost++;
    }
  }
  const key = screenOf(ev);
  if (ev.kind === 'frame' && key !== null) {
    const mine = list.filter((p) => p.kind === 'frame' && screenOf(p) === key);
    let over = mine.length - ANNOTATE_BUFFER_MAX;
    while (over > 0) {
      const victim = mine.find((p) => isEphemeral(p)) ?? mine[0];
      if (victim === undefined) break;
      mine.splice(mine.indexOf(victim), 1);
      list.splice(list.indexOf(victim), 1);
      if (!isEphemeral(victim)) lost++;
      over--;
    }
  }
  return { pending: list, lost };
}

export const collabStore = createStore<CollabState>()((set, get) => ({
  ...initial(),
  applyWbMeta: (m) => {
    set((s) => ({
      whiteboard: {
        ...s.whiteboard,
        open: m.open,
        locked: m.locked,
        participantNames: m.participantNames,
        version: m.version,
        objectCount: m.objectCount,
        bg: m.bgColor ?? null,
      },
    }));
  },
  setWbSync: (patch) => {
    set((s) => ({ whiteboard: { ...s.whiteboard, ...patch } }));
  },
  applyWbAction: (patch) => {
    set((s) => ({ whiteboard: { ...s.whiteboard, ...patch } }));
  },
  setEditor: (patch) => {
    set((s) => ({ editor: { ...s.editor, ...patch } }));
  },
  setAnnotate: (patch) => {
    set((s) => ({ annotate: { ...s.annotate, ...patch } }));
  },
  feedAnnotate: (ev) => {
    if (annotateSink !== null) {
      try {
        annotateSink(ev);
      } catch {
        // a consumer that throws must not take the bus down with it
      }
      return;
    }
    set((s) => {
      const r = buffered(s.annotate.pending, ev);
      return { annotate: { ...s.annotate, pending: r.pending, pendingLost: s.annotate.pendingLost + r.lost } };
    });
  },
  attachAnnotate: (sink, now) => {
    const stale = now === undefined ? Number.NEGATIVE_INFINITY : now - ANNOTATE_BUFFER_TTL_MS;
    const waiting = get().annotate.pending.filter((p) => !(isEphemeral(p) && p.at < stale));
    set((s) => ({ annotate: { ...s.annotate, pending: [] } }));
    annotateSink = sink;
    for (const ev of waiting) {
      try {
        sink(ev);
      } catch {
        // see feedAnnotate
      }
    }
    return () => {
      if (annotateSink === sink) annotateSink = null;
    };
  },
  setPolls: (polls) => {
    set({ polls });
  },
  upsertPoll: (poll) => {
    set((s) => {
      const i = s.polls.findIndex((p) => p.id === poll.id);
      return { polls: i < 0 ? [...s.polls, poll] : s.polls.map((p, j) => (j === i ? poll : p)) };
    });
  },
  removePoll: (pollId) => {
    set((s) => ({ polls: s.polls.filter((p) => p.id !== pollId) }));
  },
  setPlayer: (url, openedBy, scope) => {
    set({
      player: url
        ? { open: true, url, kind: playerKindOf(url), openedBy: openedBy ?? null, scope: scope ?? 'room' }
        : { open: false, url: null, kind: null, openedBy: null, scope: 'room' },
    });
  },
  setCaptionsState: (patch) => {
    set((s) => ({ captions: { ...s.captions, ...patch } }));
  },
  addCaption: (line) => {
    set((s) => {
      // an interim line of a peer is replaced, in place, by that peer's next line: speakers interleave
      let at = -1;
      for (let i = s.captions.lines.length - 1; i >= 0; i--) {
        const l = s.captions.lines[i];
        if (l !== undefined && l.peerId === line.peerId && !l.final) {
          at = i;
          break;
        }
      }
      const lines = at < 0 ? [...s.captions.lines, line] : s.captions.lines.map((l, i) => (i === at ? line : l));
      return { captions: { ...s.captions, lines: lines.slice(-CAPTION_MAX_LINES) } };
    });
  },
  clearCaptionLines: () => {
    set((s) => ({ captions: { ...s.captions, lines: [] } }));
  },
  resetCaptions: () => {
    set({ captions: initialCaptions() });
  },
  setVoiceView: (view) => {
    set({ voice: view });
  },
  resetVoice: () => {
    set({ voice: initialVoice() });
  },
  updateTransfer: (t) => {
    set((s) => {
      const transfers = new Map(s.files.transfers);
      transfers.set(t.transferId, t);
      return { files: { transfers } };
    });
  },
  removeTransfer: (transferId) => {
    set((s) => {
      if (!s.files.transfers.has(transferId)) return s;
      const transfers = new Map(s.files.transfers);
      transfers.delete(transferId);
      return { files: { transfers } };
    });
  },
  failTransfersOf: (peerId) => {
    set((s) => {
      let changed = false;
      const transfers = new Map(s.files.transfers);
      for (const [id, t] of s.files.transfers) {
        if (t.peerId === peerId && (t.state === 'active' || t.state === 'pending')) {
          transfers.set(id, { ...t, state: 'failed' });
          changed = true;
        }
      }
      return changed ? { files: { transfers } } : s;
    });
  },
  reset: () => {
    set(initial());
  },
}));

export function useCollabStore<T>(selector: (s: CollabState) => T): T {
  return useStore(collabStore, selector);
}

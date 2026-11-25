import { createStore, useStore } from 'zustand';

import type { TransferDirection, TransferState } from '../core/events/EventBus';
import type { PollView, WbMeta } from '../core/signaling/protocol.gen';

export type PlayerKind = 'youtube' | 'video' | 'audio';
export const CAPTION_MAX_LINES = 200;

export interface CaptionLine {
  peerId: string;
  text: string;
  final: boolean;
  lang: string | null;
  at: number;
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
  annotate: { active: boolean; disabledFor: string[]; ownerPeerId: string | null };
  polls: PollView[];
  player: { open: boolean; url: string | null; kind: PlayerKind | null; openedBy: string | null };
  captions: { running: boolean; lang: string | null; lines: CaptionLine[] };
  files: { transfers: ReadonlyMap<string, TransferView> };

  applyWbMeta(meta: WbMeta): void;
  /** The object model lives in core/collab/whiteboard; the store only mirrors what the UI reads (version, count, sync state). */
  setWbSync(patch: Partial<Pick<CollabState['whiteboard'], 'sync' | 'version' | 'objectCount' | 'unreadable'>>): void;
  applyWbAction(patch: Partial<CollabState['whiteboard']>): void;
  setEditor(patch: Partial<CollabState['editor']>): void;
  setAnnotate(patch: Partial<CollabState['annotate']>): void;
  setPolls(polls: PollView[]): void;
  upsertPoll(poll: PollView): void;
  removePoll(pollId: string): void;
  setPlayer(url: string | null, openedBy?: string | null): void;
  setCaptionsState(patch: Partial<CollabState['captions']>): void;
  addCaption(line: CaptionLine): void;
  updateTransfer(t: TransferView): void;
  removeTransfer(transferId: string): void;
  /** Drops transfers that involve a peer that left (their DataChannel is gone). */
  failTransfersOf(peerId: string): void;
  reset(): void;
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
  annotate: { active: false, disabledFor: [] as string[], ownerPeerId: null as string | null },
  polls: [] as PollView[],
  player: { open: false, url: null as string | null, kind: null as PlayerKind | null, openedBy: null as string | null },
  captions: { running: false, lang: null as string | null, lines: [] as CaptionLine[] },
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

export const collabStore = createStore<CollabState>()((set) => ({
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
  setPlayer: (url, openedBy) => {
    set({
      player: url
        ? { open: true, url, kind: playerKindOf(url), openedBy: openedBy ?? null }
        : { open: false, url: null, kind: null, openedBy: null },
    });
  },
  setCaptionsState: (patch) => {
    set((s) => ({ captions: { ...s.captions, ...patch } }));
  },
  addCaption: (line) => {
    set((s) => {
      // an interim line of a peer is replaced by that peer's next line
      const last = s.captions.lines[s.captions.lines.length - 1];
      const base = last && last.peerId === line.peerId && !last.final ? s.captions.lines.slice(0, -1) : s.captions.lines;
      return { captions: { ...s.captions, lines: [...base, line].slice(-CAPTION_MAX_LINES) } };
    });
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

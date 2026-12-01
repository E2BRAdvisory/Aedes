import { createStore, useStore } from 'zustand';

import type { BreakoutMoveReason } from '../core/signaling/protocol.gen';

/** Broadcast messages and help requests kept on screen at once (the oldest go first). */
export const BREAKOUT_MESSAGES_MAX = 5;
export const BREAKOUT_HELP_MAX = 20;

/**
 * The part of the breakout feature that is not the server's `breakout.state` (that lives in `roomStore.breakout`): the move in progress,
 * the broadcast messages and the help requests addressed to the local user, and the last warning. Everything here is text of another
 * participant or a fact of this tab, and is room scoped: `resetRoomScopedStores` clears it on `room.exit`, a kick and a room change.
 * Nothing here is a secret: the join tickets never enter a store (they live in `sessionStorage`, see `app/roomFlow.ts`).
 */
export interface BreakoutMigrationView {
  status: 'idle' | 'moving';
  /** Name of the room the user is going to (text of the server: render it as text). */
  roomName: string | null;
  isMain: boolean;
  reason: BreakoutMoveReason | null;
}

export interface BreakoutMessageEntry {
  id: number;
  message: string;
  fromName: string;
  fromPeerId: string;
  at: number;
}

export interface BreakoutHelpEntry {
  id: number;
  roomIndex: number;
  roomName: string;
  peerName: string;
  at: number;
}

export interface BreakoutStoreState {
  migration: BreakoutMigrationView;
  /** `breakout.warning`: the session ends at `endsAt` (server time, ms). */
  warning: { endsAt: number; remainingMs: number } | null;
  messages: readonly BreakoutMessageEntry[];
  help: readonly BreakoutHelpEntry[];

  setMigration(view: BreakoutMigrationView): void;
  endMigration(): void;
  setWarning(warning: { endsAt: number; remainingMs: number } | null): void;
  pushMessage(entry: Omit<BreakoutMessageEntry, 'id'>): void;
  dismissMessage(id: number): void;
  /** A room asked for help: one entry per room (a newer request of the same room replaces the older one). */
  pushHelp(entry: Omit<BreakoutHelpEntry, 'id'>): void;
  dismissHelp(id: number): void;
  reset(): void;
}

const IDLE: BreakoutMigrationView = { status: 'idle', roomName: null, isMain: false, reason: null };

export const breakoutStore = createStore<BreakoutStoreState>()((set) => {
  let nextId = 1;
  return {
    migration: IDLE,
    warning: null,
    messages: [],
    help: [],

    setMigration: (view) => {
      set({ migration: view });
    },
    endMigration: () => {
      set((s) => (s.migration.status === 'idle' ? s : { migration: IDLE }));
    },
    setWarning: (warning) => {
      set({ warning });
    },
    pushMessage: (entry) => {
      set((s) => ({ messages: [...s.messages, { ...entry, id: nextId++ }].slice(-BREAKOUT_MESSAGES_MAX) }));
    },
    dismissMessage: (id) => {
      set((s) => (s.messages.some((m) => m.id === id) ? { messages: s.messages.filter((m) => m.id !== id) } : s));
    },
    pushHelp: (entry) => {
      set((s) => ({ help: [...s.help.filter((h) => h.roomIndex !== entry.roomIndex), { ...entry, id: nextId++ }].slice(-BREAKOUT_HELP_MAX) }));
    },
    dismissHelp: (id) => {
      set((s) => (s.help.some((h) => h.id === id) ? { help: s.help.filter((h) => h.id !== id) } : s));
    },
    reset: () => {
      set((s) => (s.migration === IDLE && s.warning === null && s.messages.length === 0 && s.help.length === 0 ? s : { migration: IDLE, warning: null, messages: [], help: [] }));
    },
  };
});

export function useBreakoutStore<T>(selector: (s: BreakoutStoreState) => T): T {
  return useStore(breakoutStore, selector);
}

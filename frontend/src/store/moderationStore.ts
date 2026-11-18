import { createStore, useStore } from 'zustand';

/** What a moderator did to the local user (a received `moderation.*`). */
export type ModerationReceipt = 'mute' | 'hide' | 'stop_screen' | 'noise_suppression';

export interface ModerationNotice {
  id: number;
  action: ModerationReceipt;
  /** Display name of the moderator at the time of the action. Plain text, never HTML. */
  byName: string;
  /** `enabled` of `moderation.noise_suppression`. */
  enabled?: boolean;
}

/** Details of the last end state (`room.denied`, `session.kicked`) that the room store does not keep. All plain data. */
export interface EndDetail {
  /** `room.denied.detail` (a code such as `password_invalid`), never rendered verbatim. */
  detail?: string;
  retryAfterMs?: number;
  /** Relative login URL of a `unauthorized` denial; the UI navigates to it only after a same-origin check. */
  loginUrl?: string;
  /** `session.kicked`: moderator display name and reason, rendered as text. */
  byName?: string;
  reason?: string;
  banned?: boolean;
}

export interface ModerationState {
  /** Receipts not yet shown by the UI (Notices consumes them). */
  notices: readonly ModerationNotice[];
  /** Detail of the end state currently shown, `null` otherwise. */
  end: EndDetail | null;
  setEnd(detail: EndDetail): void;
  clearEnd(): void;
  push(notice: Omit<ModerationNotice, 'id'>): void;
  consume(id: number): void;
  reset(): void;
}

const MAX_PENDING = 20;

export const moderationStore = createStore<ModerationState>()((set) => {
  let seq = 0;
  return {
    notices: [],
    end: null,
    setEnd: (detail) => {
      set({ end: detail });
    },
    clearEnd: () => {
      set({ end: null });
    },
    push: (notice) => {
      seq += 1;
      const next: ModerationNotice = { ...notice, id: seq };
      set((s) => ({ notices: [...s.notices, next].slice(-MAX_PENDING) }));
    },
    consume: (id) => {
      set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
    },
    reset: () => {
      set({ notices: [] });
    },
  };
});

export function useModerationStore<T>(selector: (s: ModerationState) => T): T {
  return useStore(moderationStore, selector);
}

import { createStore, useStore } from 'zustand';

/** The one moderation dialog that may be open (they are modal, so never two). */
export type ModerationDialogRequest =
  | { kind: 'kick' | 'ban'; peerId: string; name: string }
  | { kind: 'ejectAll' }
  | { kind: 'leaveForAll' }
  | { kind: 'roomLock' };

interface DialogState {
  current: ModerationDialogRequest | null;
  open(request: ModerationDialogRequest): void;
  close(): void;
}

export const moderationDialogStore = createStore<DialogState>()((set) => ({
  current: null,
  open: (request) => {
    set({ current: request });
  },
  close: () => {
    set({ current: null });
  },
}));

export const openModerationDialog = (request: ModerationDialogRequest): void => {
  moderationDialogStore.getState().open(request);
};

export function useModerationDialog(): ModerationDialogRequest | null {
  return useStore(moderationDialogStore, (s) => s.current);
}

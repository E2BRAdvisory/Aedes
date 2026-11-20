import { createStore, useStore } from 'zustand';

/**
 * The room-level "this meeting is recorded" notice (`moderation.recording_notice`, stored by the server and replayed in
 * `room.joined`). It is room state: a presenter-level participant who records sets it for everybody. Whether the local
 * user is recording lives in `mediaStore.recording`; who else is recording lives in `peersStore` (`status.rec`).
 */
export interface RecordingNotice {
  /** Plain text from the sender (at most 300 characters, validated on arrival). Rendered as text, never as markup. */
  text: string | null;
}

export interface RecordingNoticeState {
  /** `null` = no notice is active. */
  notice: RecordingNotice | null;
  /** `active: false` clears it. An empty or blank `text` means "use the standard wording". */
  setNotice(notice: { active: boolean; text?: string | undefined } | null | undefined): void;
  reset(): void;
}

export const recordingStore = createStore<RecordingNoticeState>()((set) => ({
  notice: null,
  setNotice: (notice) => {
    if (notice === null || notice === undefined || !notice.active) {
      set({ notice: null });
      return;
    }
    const text = notice.text?.trim() ?? '';
    set({ notice: { text: text === '' ? null : text } });
  },
  reset: () => {
    set({ notice: null });
  },
}));

export function useRecordingStore<T>(selector: (s: RecordingNoticeState) => T): T {
  return useStore(recordingStore, selector);
}

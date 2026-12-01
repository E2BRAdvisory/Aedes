import { createStore, useStore } from 'zustand';

/** What the share dialog opens with. `targetPeerId` preselects one recipient; `url` prefills the field (a link from the chat). */
export interface ShareVideoRequest {
  url?: string;
  targetPeerId?: string;
}

interface ShareVideoState {
  request: ShareVideoRequest | null;
  open(request: ShareVideoRequest): void;
  close(): void;
}

/** The one share dialog that may be open (it is modal). `ShareVideoDialog` renders it; anything can open it. */
export const shareVideoStore = createStore<ShareVideoState>()((set) => ({
  request: null,
  open: (request) => {
    set({ request });
  },
  close: () => {
    set({ request: null });
  },
}));

export function useShareVideoRequest(): ShareVideoRequest | null {
  return useStore(shareVideoStore, (s) => s.request);
}

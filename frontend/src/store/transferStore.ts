import { createStore, useStore } from 'zustand';

import type { TransferInfo } from '../core/webrtc/FileTransfer';

/**
 * P2P file transfers of the current room (P5-T04): one row per transfer, written only by the file-transfer engine through
 * `app/services.ts`. Room-scoped: `resetRoomScopedStores` (bindings) clears it on `room.exit`, a kick and a room change, so no
 * row, name or peer id survives into the next room. Names in the rows are already sanitised; render them as text.
 */
export interface TransferStoreState {
  transfers: ReadonlyMap<string, TransferInfo>;
  upsert(info: TransferInfo): void;
  remove(id: string): void;
  reset(): void;
}

export const transferStore = createStore<TransferStoreState>()((set) => ({
  transfers: new Map(),
  upsert: (info) => {
    set((s) => {
      const transfers = new Map(s.transfers);
      transfers.set(info.id, info);
      return { transfers };
    });
  },
  remove: (id) => {
    set((s) => {
      if (!s.transfers.has(id)) return s;
      const transfers = new Map(s.transfers);
      transfers.delete(id);
      return { transfers };
    });
  },
  reset: () => {
    set((s) => (s.transfers.size === 0 ? s : { transfers: new Map() }));
  },
}));

export function useTransferStore<T>(selector: (s: TransferStoreState) => T): T {
  return useStore(transferStore, selector);
}

/** Ids, newest first (stable tie-break on the id). Use with `useShallow`. */
export const selectTransferIds = (s: TransferStoreState): string[] =>
  [...s.transfers.values()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((t) => t.id);

/** Incoming offers waiting for the user: the Files tab badge. */
export const selectPendingOfferCount = (s: TransferStoreState): number => {
  let n = 0;
  for (const t of s.transfers.values()) if (t.direction === 'receive' && t.status === 'offered') n++;
  return n;
};

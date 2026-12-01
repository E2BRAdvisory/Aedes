/** Hooks of the chat panel that turn a peer id into text. Names come from the peers list (or what it said when the message arrived), never from a payload. */
import { chatStore, useChatStore } from '../../../store/chatStore';
import { peersStore, usePeersStore } from '../../../store/peersStore';
import { roomStore, useRoomStore } from '../../../store/roomStore';

/** The id of the local participant (`null` before the join). */
export const useSelfId = (): string | null => useRoomStore((s) => s.selfPeerId);

/** Whether `peerId` is in the room now (the local participant counts). */
export const usePeerPresent = (peerId: string): boolean => usePeersStore((s) => s.peers.has(peerId) || s.self?.peerId === peerId);

/**
 * Display name of a participant: the live one while they are in the room, else the name their last message carried, else
 * `null` (the caller writes its own fallback, in the user's language).
 */
export function usePeerName(peerId: string): string | null {
  const live = usePeersStore((s) => (s.self?.peerId === peerId ? s.self.name : (s.peers.get(peerId)?.name ?? null)));
  const remembered = useChatStore((s) => {
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m?.from === peerId && m.fromName !== undefined) return m.fromName;
    }
    return null;
  });
  return live ?? remembered;
}

/** Non-hook form for event handlers. */
export function peerNameNow(peerId: string): string | null {
  const ps = peersStore.getState();
  const live = ps.self?.peerId === peerId ? ps.self.name : ps.peers.get(peerId)?.name;
  if (live !== undefined) return live;
  const messages = chatStore.getState().messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.from === peerId && m.fromName !== undefined) return m.fromName;
  }
  return null;
}

export const selfIdNow = (): string | null => roomStore.getState().selfPeerId;

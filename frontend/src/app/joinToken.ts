/**
 * Peer token (`?token=`) kept in module memory only, bound to the room it arrived for. Never in storage, stores or the
 * bus. It is dropped on explicit exit, when another room is entered and on reload (the address bar no longer has it).
 */
let bound: { roomId: string; token: string } | null = null;

export function setJoinToken(roomId: string, token: string): void {
  bound = { roomId, token };
}

/** The token for `roomId`; asking for another room discards the stored one. */
export function getJoinToken(roomId: string): string | undefined {
  if (bound === null) return undefined;
  if (bound.roomId !== roomId) {
    bound = null;
    return undefined;
  }
  return bound.token;
}

export function clearJoinToken(): void {
  bound = null;
}

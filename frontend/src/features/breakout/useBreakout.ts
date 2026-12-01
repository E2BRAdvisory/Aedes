import { useMemo } from 'react';

import type { BreakoutState } from '../../core/signaling/protocol.gen';
import { usePeersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';

/** The breakout state this client sees, `null` until the server says something (a room without a session has `{active:false}`). */
export function useBreakoutState(): BreakoutState | null {
  return useRoomStore((s) => s.breakout.state);
}

/** `serverNow - localNow` measured when the state arrived. */
export function useBreakoutClockOffset(): number {
  return useRoomStore((s) => s.breakout.clockOffset);
}

/**
 * Whether the user manages breakout rooms: the hub's own verdict once it has sent a state, the role until then. The More menu entry is
 * shown to managers only; the hub refuses everyone else anyway.
 */
export function useIsBreakoutManager(): boolean {
  const state = useBreakoutState();
  const role = useRoomStore((s) => s.role);
  return state?.isManager ?? (role === 'host' || role === 'presenter');
}

/** `limits.breakoutMaxRooms` of the welcome (the hub's ceiling; 20 when the welcome did not carry it). */
export function useBreakoutMaxRooms(): number {
  return useRoomStore((s) => {
    const n: number | undefined = (s.serverInfo?.limits as { breakoutMaxRooms?: number } | undefined)?.breakoutMaxRooms;
    return typeof n === 'number' && n >= 1 ? n : 20;
  });
}

export interface Assignable {
  id: string;
  name: string;
  presenter: boolean;
}

/** The other participants of the room, for the assignment of a session about to open. Stable until the list changes. */
export function useAssignablePeers(): Assignable[] {
  const peers = usePeersStore((s) => s.peers);
  return useMemo(() => [...peers.values()].map((p) => ({ id: p.peerId, name: p.name, presenter: p.role === 'host' || p.role === 'presenter' })), [peers]);
}

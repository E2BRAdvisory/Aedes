import { createStore, useStore } from 'zustand';

import type {
  BreakoutState,
  DenyReason,
  Features,
  IdentitySummary,
  KickKind,
  LobbyEntry,
  LobbyRejectReason,
  Limits,
  Role,
  ServerMeta,
} from '../core/signaling/protocol.gen';

export type RoomConnection = 'idle' | 'connecting' | 'joined' | 'resuming' | 'lobby' | 'denied' | 'ended';

/** Server capabilities from `session.welcome` (survive room changes: they belong to the session). */
export interface ServerInfo {
  features: Features;
  limits: Limits;
  server: ServerMeta;
  identity: IdentitySummary;
}

export interface RoomFlags {
  locked?: boolean;
  joinLocked?: boolean;
  lobbyEnabled?: boolean;
  hostId?: string | null;
}

export interface JoinedSnapshot {
  roomId: string;
  mainRoomId: string;
  selfPeerId: string;
  role: Role;
  locked: boolean;
  joinLocked: boolean;
  lobbyEnabled: boolean;
  maxParticipants: number;
  hostId: string | null;
  timeLimit: { endsAt: number; graceUntil: number | null } | null;
  breakout: BreakoutView | null;
  lobbyWaiting: LobbyEntry[];
}

export interface LobbyWait {
  /** 1-based place in line when the server last said it (at the join and after a resume): it is not pushed on every change. */
  position: number;
  /** Server time (unix ms) at which the wait started. */
  since: number;
}

export interface BreakoutView {
  state: BreakoutState | null;
  /** serverNow - localNow, from `breakout.state.now` */
  clockOffset: number;
  myRoom: { index: number; name: string } | null;
}

/** `name_taken`: the display name is held by another session of the room; `error`: any other refusal of the join. */
export type RejoinRefusal = 'name_taken' | 'error';

export interface RoomState {
  roomId: string | null;
  mainRoomId: string | null;
  selfPeerId: string | null;
  role: Role | null;
  connection: RoomConnection;
  /** P4-T13: why the connection is `resuming` (`shutdown` = announced server restart, null = network loss). Cleared when the connection leaves `resuming`. */
  resumeCause: 'shutdown' | null;
  /** P4-T13: the server's `reconnectAfterMs` hint of a shutdown (finite, 0..RECONNECT_HINT_MAX_MS); null otherwise. */
  reconnectAfterMs: number | null;
  deniedReason: DenyReason | LobbyRejectReason | null;
  endedReason: KickKind | 'room_closed' | 'superseded' | 'shutdown' | null;
  locked: boolean;
  joinLocked: boolean;
  lobbyEnabled: boolean;
  hostId: string | null;
  maxParticipants: number | null;
  lobbyWaiting: LobbyEntry[];
  /** P5-T12: the local user's own wait in the lobby (`lobby.waiting`): place in line and the server time the wait started. Null outside the lobby. */
  lobbyWait: LobbyWait | null;
  timeLimit: { endsAt: number; graceUntil: number | null } | null;
  breakout: BreakoutView;
  clavis: { enabled: boolean; fingerprint: string | null };
  /** serverTime - localTime measured at `session.welcome` (milliseconds). */
  clockOffsetMs: number;
  serverInfo: ServerInfo | null;
  /**
   * Why a "Use here" / "Join again" (a fresh session that joins again) came back refused: the user must go back to the prejoin and fix it.
   * Set by the room runtime AFTER the visit was released, read and cleared by the join page. Not part of the room (`resetRoom` keeps it).
   */
  rejoinRefusal: RejoinRefusal | null;

  setSession(selfPeerId: string, serverInfo: ServerInfo, clockOffsetMs: number): void;
  setRejoinRefusal(refusal: RejoinRefusal | null): void;
  setConnection(connection: RoomConnection): void;
  /** P4-T13: marks the pending reconnection as an announced server shutdown (the hint is clamped). */
  setShutdown(reconnectAfterMs: number): void;
  setJoined(snapshot: JoinedSnapshot): void;
  setDenied(reason: DenyReason | LobbyRejectReason, connection?: 'denied' | 'lobby'): void;
  setEnded(reason: NonNullable<RoomState['endedReason']>): void;
  applyRoomFlags(flags: RoomFlags): void;
  setRole(role: Role): void;
  setLobbyList(entries: LobbyEntry[]): void;
  /** P5-T12: records `lobby.waiting` (position and start of the wait) and puts the connection in `lobby`. */
  setLobbyWait(wait: LobbyWait): void;
  setTimeLimit(timeLimit: RoomState['timeLimit']): void;
  setBreakoutState(state: BreakoutState | null, clockOffset?: number): void;
  setClavis(clavis: RoomState['clavis']): void;
  /** Forgets the room but keeps what belongs to the session (self id, serverInfo, clock offset, clavis). */
  resetRoom(): void;
}

export const RECONNECT_HINT_MAX_MS = 60_000;

const emptyBreakout = (): BreakoutView => ({ state: null, clockOffset: 0, myRoom: null });

const roomInitial = () => ({
  roomId: null,
  mainRoomId: null,
  role: null,
  connection: 'idle' as RoomConnection,
  resumeCause: null as RoomState['resumeCause'],
  reconnectAfterMs: null as number | null,
  deniedReason: null,
  endedReason: null,
  locked: false,
  joinLocked: false,
  lobbyEnabled: false,
  hostId: null,
  maxParticipants: null,
  lobbyWaiting: [] as LobbyEntry[],
  lobbyWait: null as LobbyWait | null,
  timeLimit: null,
  breakout: emptyBreakout(),
});

export const roomStore = createStore<RoomState>()((set) => ({
  ...roomInitial(),
  selfPeerId: null,
  clavis: { enabled: false, fingerprint: null },
  clockOffsetMs: 0,
  serverInfo: null,
  rejoinRefusal: null,

  setRejoinRefusal: (rejoinRefusal) => {
    set({ rejoinRefusal });
  },
  setSession: (selfPeerId, serverInfo, clockOffsetMs) => {
    set({ selfPeerId, serverInfo, clockOffsetMs });
  },
  setConnection: (connection) => {
    set(connection === 'resuming' ? { connection } : { connection, resumeCause: null, reconnectAfterMs: null });
  },
  setShutdown: (reconnectAfterMs) => {
    const ms = Number.isFinite(reconnectAfterMs) ? Math.min(RECONNECT_HINT_MAX_MS, Math.max(0, reconnectAfterMs)) : null;
    set((s) => (s.connection === 'resuming' ? { resumeCause: 'shutdown', reconnectAfterMs: ms } : s));
  },
  setJoined: (s) => {
    set({
      roomId: s.roomId,
      mainRoomId: s.mainRoomId,
      selfPeerId: s.selfPeerId,
      role: s.role,
      connection: 'joined',
      resumeCause: null,
      reconnectAfterMs: null,
      deniedReason: null,
      endedReason: null,
      locked: s.locked,
      joinLocked: s.joinLocked,
      lobbyEnabled: s.lobbyEnabled,
      maxParticipants: s.maxParticipants,
      hostId: s.hostId,
      timeLimit: s.timeLimit,
      breakout: s.breakout ?? emptyBreakout(),
      lobbyWaiting: s.lobbyWaiting,
      lobbyWait: null,
    });
  },
  setDenied: (reason, connection = 'denied') => {
    set({ deniedReason: reason, connection, lobbyWait: null });
  },
  setEnded: (reason) => {
    set({ endedReason: reason, connection: 'ended', lobbyWait: null });
  },
  applyRoomFlags: (f) => {
    set((s) => ({
      locked: f.locked ?? s.locked,
      joinLocked: f.joinLocked ?? s.joinLocked,
      lobbyEnabled: f.lobbyEnabled ?? s.lobbyEnabled,
      hostId: f.hostId === undefined ? s.hostId : f.hostId,
    }));
  },
  setRole: (role) => {
    set({ role });
  },
  setLobbyList: (lobbyWaiting) => {
    set({ lobbyWaiting });
  },
  setLobbyWait: (lobbyWait) => {
    set({ lobbyWait, connection: 'lobby', resumeCause: null, reconnectAfterMs: null });
  },
  setTimeLimit: (timeLimit) => {
    set({ timeLimit });
  },
  setBreakoutState: (state, clockOffset) => {
    set((s) => ({
      breakout: {
        state,
        clockOffset: clockOffset ?? s.breakout.clockOffset,
        myRoom: state?.room ? { index: state.room.index, name: state.room.name } : null,
      },
    }));
  },
  setClavis: (clavis) => {
    set({ clavis });
  },
  resetRoom: () => {
    set(roomInitial());
  },
}));

export function useRoomStore<T>(selector: (s: RoomState) => T): T {
  return useStore(roomStore, selector);
}

/** Server unix ms "now", from the local clock and the offset measured at welcome. */
export const selectServerNow = (s: RoomState, localNow: number): number => localNow + s.clockOffsetMs;

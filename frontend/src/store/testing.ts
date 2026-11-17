/** Test fixtures shared by the store tests (not imported by production code). */
import type { PeerInfo, PollView, RoomJoined, ServerToClient, SessionWelcome } from '../core/signaling/protocol.gen';

export function peerInfo(peerId: string, over: Partial<PeerInfo> = {}): PeerInfo {
  return {
    peerId,
    displayName: `name-${peerId}`,
    role: 'guest',
    media: { hasAudio: true, hasVideo: true, audio: true, video: false, screen: false, hand: false, rec: false, privacy: false },
    joinedAt: 1,
    connection: 'online',
    authenticated: false,
    nameVerified: false,
    ...over,
  };
}

export function poll(id: string, votes = 0): PollView {
  return {
    id,
    question: 'q',
    anonymous: false,
    open: true,
    createdAt: 1,
    creatorName: 'c',
    isMine: false,
    myVote: -1,
    totalVotes: votes,
    options: [{ text: 'a', votes }, { text: 'b', votes: 0 }],
  };
}

export function joined(roomId: string, self: PeerInfo, peers: PeerInfo[], over: Partial<RoomJoined> = {}): RoomJoined {
  return {
    roomId,
    mainRoomId: roomId,
    resumed: false,
    self,
    peers,
    room: { locked: false, joinLocked: false, lobbyEnabled: false, maxParticipants: 8, createdAt: 1 },
    ice: { servers: [], transportPolicy: 'all', expiresAt: 0 },
    polls: [],
    wb: { version: 0, objectCount: 0, locked: false, participantNames: false, open: false },
    annotations: { disabled: [], shapes: [], texts: [] },
    aiPolicy: { enabled: true, broadcastAllowed: true, broadcastProviders: [], privateAllowed: true, byokAllowed: false },
    apiToken: { apiToken: 'x', expiresAt: 0 },
    ...over,
  };
}

export function welcome(over: Partial<SessionWelcome> = {}): SessionWelcome {
  return {
    sessionId: 's',
    peerId: 'self',
    resumeToken: 't',
    resumeGraceMs: 30000,
    resumed: false,
    serverTime: 10_000,
    protocol: { major: 1, minor: 0 },
    server: { version: '1.0.0' },
    identity: { authenticated: false, kind: 'anonymous', nameLocked: false, presenterHint: false },
    features: {
      lobby: true, breakout: true, polls: true, whiteboard: true, annotate: true, editor: true,
      fileTransfer: { enabled: true, maxBytes: 100 }, captions: {} as never, translation: {} as never, ai: {} as never,
      gifSearch: false, geo: false, player: true, recording: true, ban: true, e2eeRelay: false,
      survey: {} as never, redirect: {} as never, hostProtected: false, userAuth: false,
    },
    limits: {} as never,
    ice: { servers: [], transportPolicy: 'all', expiresAt: 0 },
    heartbeat: { pingIntervalMs: 1, clientIdleProbeMs: 1, clientProbeTimeoutMs: 1 },
    ...over,
  };
}

/** Builds a narrowed server envelope. */
export function srv<T extends ServerToClient['type']>(
  type: T,
  payload: Extract<ServerToClient, { type: T }>['payload'],
  extra: { senderId?: string; targetPeerId?: string } = {},
): Extract<ServerToClient, { type: T }> {
  return { id: `id-${type}`, type, payload, ...extra } as Extract<ServerToClient, { type: T }>;
}

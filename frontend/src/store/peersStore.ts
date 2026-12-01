import { createStore, useStore } from 'zustand';

import type { PeerStats } from '../core/webrtc/StatsMonitor';
import type { IcePath, MediaRole, PeerIceState } from '../core/events/EventBus';
import type { ConnState, PeerChanges, PeerInfo, PeerMediaPatch, Role } from '../core/signaling/protocol.gen';

export interface PeerStatus {
  hasAudio: boolean;
  hasVideo: boolean;
  audio: boolean;
  video: boolean;
  screen: boolean;
  hand: boolean;
  rec: boolean;
  privacy: boolean;
}

export interface PeerView {
  peerId: string;
  name: string;
  avatar: string | null;
  role: Role;
  authenticated: boolean;
  nameVerified: boolean;
  joinedAt: number;
  status: PeerStatus;
  connection: {
    signaling: ConnState;
    ice: PeerIceState;
    /** The pair gave up recovering (manual retry offered); cleared by the next ICE state other than `failed`. */
    failed: boolean;
    path: IcePath;
    rttMs: number | null;
    bitrateKbps: number | null;
  };
  /**
   * MediaStream references only; their lifecycle belongs to core. The pre-negotiated screen transceiver delivers its stream as soon
   * as the pair connects, long before anybody shares: `streams.screen` existing does NOT mean a screen is shared. What the UI
   * shows is `sharedScreenStream(peer)` (the stream AND `status.screen`, the signalled fact).
   */
  streams: { mic?: MediaStream; cam?: MediaStream; screen?: MediaStream };
  speaking: boolean;
  volumeLevel: number;
  localVolume: number;
  pinned: boolean;
  /** P4-T11: last full sample; only present while the network panel has been visible. */
  stats?: PeerStats;
}

export interface PeersState {
  self: PeerView | null;
  peers: ReadonlyMap<string, PeerView>;

  /** Replaces the whole set (authoritative `room.joined` snapshot); streams of surviving peers are kept. */
  setPeers(self: PeerInfo, others: PeerInfo[]): void;
  upsertPeer(info: PeerInfo): void;
  applyChanges(peerId: string, changes: PeerChanges): void;
  removePeer(peerId: string): void;
  setPeerStatus(peerId: string, patch: PeerMediaPatch): void;
  setPeerStream(peerId: string, role: MediaRole, stream: MediaStream | null): void;
  setPeerPath(peerId: string, path: IcePath, rttMs?: number, bitrateKbps?: number): void;
  setPeerConnection(peerId: string, patch: { ice?: PeerIceState; signaling?: ConnState; failed?: boolean }): void;
  setSpeaking(peerId: string, speaking: boolean, level?: number): void;
  setLocalVolume(peerId: string, volume: number): void;
  setPinned(peerId: string | null): void;
  reset(): void;
  /** P4-T11 */
  setPeerStats(peerId: string, stats: PeerStats): void;
}

/** The screen stream of a peer that is really sharing (the signalled `status.screen` is true); undefined otherwise, however stale the stream is. */
export function sharedScreenStream(p: PeerView | null | undefined): MediaStream | undefined {
  return p?.status.screen === true ? p.streams.screen : undefined;
}

export function viewOf(info: PeerInfo, previous?: PeerView): PeerView {
  return {
    peerId: info.peerId,
    name: info.displayName,
    avatar: info.avatar ?? null,
    role: info.role,
    authenticated: info.authenticated,
    nameVerified: info.nameVerified,
    joinedAt: info.joinedAt,
    status: {
      hasAudio: info.media.hasAudio,
      hasVideo: info.media.hasVideo,
      audio: info.media.audio,
      video: info.media.video,
      screen: info.media.screen,
      hand: info.media.hand,
      rec: info.media.rec,
      privacy: info.media.privacy,
    },
    connection: {
      signaling: info.connection,
      ice: previous?.connection.ice ?? 'new',
      failed: previous?.connection.failed ?? false,
      path: previous?.connection.path ?? 'unknown',
      rttMs: previous?.connection.rttMs ?? null,
      bitrateKbps: previous?.connection.bitrateKbps ?? null,
    },
    streams: previous?.streams ?? {},
    speaking: previous?.speaking ?? false,
    volumeLevel: previous?.volumeLevel ?? 0,
    localVolume: previous?.localVolume ?? 1,
    pinned: previous?.pinned ?? false,
  };
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Defined properties of a patch only (exactOptionalPropertyTypes-safe merge). */
function definedEntries(patch: PeerMediaPatch): Partial<PeerStatus> {
  const out: Partial<PeerStatus> = {};
  for (const k of ['hasAudio', 'hasVideo', 'audio', 'video', 'screen', 'hand', 'rec', 'privacy'] as const) {
    const v = patch[k];
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export const peersStore = createStore<PeersState>()((set) => {
  /** Applies `fn` to an existing peer; unknown peers are ignored (a late event after `peer.left`). */
  const update = (peerId: string, fn: (p: PeerView) => PeerView): void => {
    set((s) => {
      const cur = s.peers.get(peerId);
      if (!cur) return s;
      const peers = new Map(s.peers);
      peers.set(peerId, fn(cur));
      return { peers };
    });
  };

  return {
    self: null,
    peers: new Map(),

    setPeers: (self, others) => {
      set((s) => {
        const peers = new Map<string, PeerView>();
        for (const info of others) peers.set(info.peerId, viewOf(info, s.peers.get(info.peerId)));
        return { self: viewOf(self, s.self ?? undefined), peers };
      });
    },
    upsertPeer: (info) => {
      set((s) => {
        const peers = new Map(s.peers);
        peers.set(info.peerId, viewOf(info, s.peers.get(info.peerId)));
        return { peers };
      });
    },
    applyChanges: (peerId, changes) => {
      const apply = (p: PeerView): PeerView => ({
        ...p,
        name: changes.displayName ?? p.name,
        avatar: changes.avatar === undefined ? p.avatar : changes.avatar === '' ? null : changes.avatar,
        role: changes.role ?? p.role,
        status: changes.media ? { ...p.status, ...definedEntries(changes.media) } : p.status,
        connection: changes.connection ? { ...p.connection, signaling: changes.connection } : p.connection,
      });
      set((s) => {
        if (s.self?.peerId === peerId) return { self: apply(s.self) };
        const cur = s.peers.get(peerId);
        if (!cur) return s;
        const peers = new Map(s.peers);
        peers.set(peerId, apply(cur));
        return { peers };
      });
    },
    removePeer: (peerId) => {
      set((s) => {
        if (!s.peers.has(peerId)) return s;
        const peers = new Map(s.peers);
        peers.delete(peerId);
        return { peers };
      });
    },
    setPeerStatus: (peerId, patch) => {
      update(peerId, (p) => ({ ...p, status: { ...p.status, ...definedEntries(patch) } }));
    },
    setPeerStream: (peerId, role, stream) => {
      update(peerId, (p) => {
        const streams: PeerView['streams'] = { ...p.streams };
        if (stream) streams[role] = stream;
        else if (role === 'mic') delete streams.mic;
        else if (role === 'cam') delete streams.cam;
        else delete streams.screen;
        return { ...p, streams };
      });
    },
    setPeerPath: (peerId, path, rttMs, bitrateKbps) => {
      update(peerId, (p) => ({
        ...p,
        connection: {
          ...p.connection,
          path,
          rttMs: rttMs ?? p.connection.rttMs,
          bitrateKbps: bitrateKbps ?? p.connection.bitrateKbps,
        },
      }));
    },
    setPeerConnection: (peerId, patch) => {
      update(peerId, (p) => ({
        ...p,
        connection: {
          ...p.connection,
          ice: patch.ice ?? p.connection.ice,
          signaling: patch.signaling ?? p.connection.signaling,
          failed: patch.failed ?? (patch.ice !== undefined && patch.ice !== 'failed' ? false : p.connection.failed),
        },
      }));
    },
    setSpeaking: (peerId, speaking, level) => {
      const apply = (p: PeerView): PeerView => ({ ...p, speaking, volumeLevel: level === undefined ? p.volumeLevel : clamp01(level) });
      set((s) => {
        if (s.self?.peerId === peerId) return { self: apply(s.self) };
        const cur = s.peers.get(peerId);
        if (!cur) return s;
        const peers = new Map(s.peers);
        peers.set(peerId, apply(cur));
        return { peers };
      });
    },
    setLocalVolume: (peerId, volume) => {
      update(peerId, (p) => ({ ...p, localVolume: clamp01(volume) }));
    },
    setPinned: (peerId) => {
      set((s) => {
        const peers = new Map<string, PeerView>();
        for (const [id, p] of s.peers) peers.set(id, p.pinned === (id === peerId) ? p : { ...p, pinned: id === peerId });
        return { peers };
      });
    },
    reset: () => {
      set({ self: null, peers: new Map() });
    },
    setPeerStats: (peerId, stats) => {
      set((s) => {
        const cur = s.peers.get(peerId);
        if (!cur) return s;
        const a = cur.stats;
        if (a !== undefined && (Object.keys(stats) as (keyof PeerStats)[]).every((k) => a[k] === stats[k])) return s;
        const peers = new Map(s.peers);
        peers.set(peerId, { ...cur, stats });
        return { peers };
      });
    },
  };
});

export function usePeersStore<T>(selector: (s: PeersState) => T): T {
  return useStore(peersStore, selector);
}

/** Stable-order list for rendering (by join time, then id). Returns a new array: wrap the selector with `useShallow`. */
export const selectPeerList = (s: PeersState): PeerView[] =>
  [...s.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt || a.peerId.localeCompare(b.peerId));

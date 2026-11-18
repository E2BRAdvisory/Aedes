import type { PeerView } from '../../store/peersStore';

/** What the status needs of one remote pair (a subset of `PeerView`, so tests and the pure function stay light). */
export interface PairInput {
  peerId: string;
  ice: PeerView['connection']['ice'];
  failed: boolean;
  path: PeerView['connection']['path'];
  rttMs: number | null;
}

export type IceStatusKind = 'alone' | 'connecting' | 'reconnecting' | 'direct' | 'relayed' | 'failed';

export interface IceStatusModel {
  kind: IceStatusKind;
  /** Direct: median RTT in ms over the direct pairs that report one; `null` when none does. */
  rttMs: number | null;
  /** Relayed: pairs going through the TURN relay (k) out of the connected pairs (N). */
  relayed: number;
  connected: number;
  /** Failed: the pairs that gave up recovering (retry targets). */
  failedPeerIds: string[];
}

export const pairOf = (p: PeerView): PairInput => ({
  peerId: p.peerId,
  ice: p.connection.ice,
  failed: p.connection.failed,
  path: p.connection.path,
  rttMs: p.connection.rttMs,
});

/** Median of the finite, non-negative values (even count: mean of the two middle ones, rounded); `null` for none. */
export function medianRtt(values: readonly (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = v.length >> 1;
  const m = v.length % 2 === 1 ? v[mid] : ((v[mid - 1] ?? 0) + (v[mid] ?? 0)) / 2;
  return Math.round(m ?? 0);
}

/**
 * Header ICE status from the remote pairs. Precedence: failure (any pair gave up, or ICE `failed`) > relayed (some
 * connected pair goes through TURN) > direct (every connected pair with a known path is direct) > reconnecting (no
 * connected pair, some `disconnected`) > connecting (no connected pair yet, or only connected pairs whose path is not
 * known yet) > alone. Pairs still negotiating, `disconnected` pairs next to healthy ones and connected pairs awaiting
 * their path do not change the label (a newcomer must not flip a healthy "P2P Direct"; the pair that stays
 * `disconnected` for good ends as `failed`, which is when the state turns terracotta). `connected` is the number of
 * pairs with a known path, the N of "k/N". `closed` pairs are gone and not counted. A room that is not joined is
 * `connecting`.
 */
export function deriveIceStatus(pairs: readonly PairInput[], joined = true): IceStatusModel {
  const live = pairs.filter((p) => p.ice !== 'closed');
  const failedPeerIds = live.filter((p) => p.failed || p.ice === 'failed').map((p) => p.peerId);
  const connectedPairs = live.filter((p) => !failedPeerIds.includes(p.peerId) && (p.ice === 'connected' || p.ice === 'completed'));
  const known = connectedPairs.filter((p) => p.path === 'direct' || p.path === 'relayed');
  const relayed = known.filter((p) => p.path === 'relayed').length;
  const base = { rttMs: null, relayed, connected: known.length, failedPeerIds };
  if (!joined) return { ...base, kind: 'connecting', failedPeerIds: [] };
  if (failedPeerIds.length > 0) return { ...base, kind: 'failed' };
  if (live.length === 0) return { ...base, kind: 'alone' };
  if (known.length === 0) return { ...base, kind: connectedPairs.length === 0 && live.some((p) => p.ice === 'disconnected') ? 'reconnecting' : 'connecting' };
  if (relayed > 0) return { ...base, kind: 'relayed' };
  return { ...base, kind: 'direct', rttMs: medianRtt(known.map((p) => p.rttMs)) };
}

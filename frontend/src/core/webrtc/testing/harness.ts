/** Test harness: two `PeerSession`s (A impolite, B polite) over fake PCs and an in-memory signaling link. Tests only. */
import { createEventBus, type CoreEventName, type CoreEvents, type EventBus } from '../../events/EventBus';
import { PeerSession, type PeerSessionOptions } from '../PeerSession';
import { FakeClock, FakeMediaTrack, FakePcFactory, PeerLink, fakeCreateStream, settle, type LinkedMessage } from './FakePeerConnection';
import type { TransceiverRole } from '../transceivers';

export const ID_A = '0190aaaa-0000-7000-8000-000000000001'; // smaller id: impolite
export const ID_B = '0190bbbb-0000-7000-8000-000000000002'; // greater id: polite

export interface Side {
  id: string;
  session: PeerSession;
  factory: FakePcFactory;
  bus: EventBus;
  events: { type: CoreEventName; payload: unknown }[];
  tracks: Map<TransceiverRole, FakeMediaTrack>;
}

export interface Pair {
  clock: FakeClock;
  link: PeerLink;
  a: Side;
  b: Side;
  warnings: unknown[][];
  /** Messages a side had sent when its session was closed from a listener (tests that close mid-transition). */
  closedAt: Map<'a' | 'b', number>;
  /** Starts both sessions and delivers every message until quiescence. */
  connect(): Promise<void>;
  sent(from: string, type: string): LinkedMessage[];
}

export interface PairOptions {
  statsIntervalMs?: number;
  aTracks?: Partial<Record<TransceiverRole, 'audio' | 'video'>>;
  bTracks?: Partial<Record<TransceiverRole, 'audio' | 'video'>>;
  extra?: (self: 'a' | 'b') => Partial<PeerSessionOptions>;
}

const ALL_EVENTS: CoreEventName[] = ['peer.connection', 'peer.path', 'peer.stream'];

function makeSide(id: string, remote: string, initiator: boolean, link: PeerLink, clock: FakeClock, warnings: unknown[][], tracks: PairOptions['aTracks'], opts: PairOptions, which: 'a' | 'b'): Side {
  const bus = createEventBus();
  const events: Side['events'] = [];
  for (const type of ALL_EVENTS) bus.on(type, (payload: CoreEvents[typeof type]) => events.push({ type, payload }));
  const factory = new FakePcFactory(which.toUpperCase());
  const trackMap = new Map<TransceiverRole, FakeMediaTrack>();
  for (const [role, kind] of Object.entries(tracks ?? {}) as [TransceiverRole, 'audio' | 'video'][]) trackMap.set(role, new FakeMediaTrack(kind));
  const session = new PeerSession({
    selfId: id,
    remoteId: remote,
    initiator,
    iceConfiguration: { iceServers: [] },
    signaling: link.portOf(id),
    bus,
    localTrack: (role) => trackMap.get(role)?.asTrack() ?? null,
    createPeerConnection: factory.create,
    createStream: fakeCreateStream,
    clock,
    logger: { warn: (...args) => warnings.push(args) },
    statsIntervalMs: opts.statsIntervalMs ?? 0,
    ...(opts.extra?.(which) ?? {}),
  });
  link.attach(id, session);
  return { id, session, factory, bus, events, tracks: trackMap };
}

/** A is the joiner (initiator); B an existing member (responder). */
export function makePair(opts: PairOptions = {}): Pair {
  const clock = new FakeClock();
  const link = new PeerLink();
  const warnings: unknown[][] = [];
  const a = makeSide(ID_A, ID_B, true, link, clock, warnings, opts.aTracks, opts, 'a');
  const b = makeSide(ID_B, ID_A, false, link, clock, warnings, opts.bTracks, opts, 'b');
  return {
    clock,
    link,
    a,
    b,
    warnings,
    closedAt: new Map(),
    async connect() {
      a.session.start();
      b.session.start();
      await link.drain();
    },
    sent: (from, type) => link.sentLog.filter((m) => m.senderId === from && m.type === type),
  };
}

export { settle };

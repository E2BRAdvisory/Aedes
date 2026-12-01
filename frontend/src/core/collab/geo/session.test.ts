import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../../events/EventBus';
import { SignalingRequestError } from '../../signaling/ack';
import type { GeoDenyReason, GeoPosition } from '../../signaling/protocol.gen';
import { ManualClock } from '../annotations/testing';
import type { LocateOutcome } from './locate';
import { GEO_INCOMING_MAX, GEO_OUTGOING_MAX, GEO_REQUEST_TTL_MS, GEO_SEEN_MAX, GEO_WAIT_MS, GeoSession, type GeoPort } from './session';

const ME = '0190a5c2-7e00-7000-8000-00000000f001';
const BO = '0190a5c2-7e00-7000-8000-00000000f002';
const CY = '0190a5c2-7e00-7000-8000-00000000f003';
const DI = '0190a5c2-7e00-7000-8000-00000000f004';
const POS: GeoPosition = { lat: 45.5, lon: 9.1, accuracy: 12, altitude: 120, timestamp: 1_700_000_000_000 };
const rid = (n: number): string => `0190a5c2-7e00-7000-8000-${String(n).padStart(12, '0')}`;

interface Sent {
  type: string;
  payload: Record<string, unknown>;
  targetPeerId: string | undefined;
}

class FakeClient {
  readonly sent: Sent[] = [];
  /** Per type: how the next requests end. */
  fail: Record<string, unknown> = {};
  /** A request that stays open until released. */
  gate: Promise<void> | null = null;
  request = async (type: string, payload: unknown, opts: { targetPeerId?: string } = {}): Promise<{ kind: 'ack'; result: undefined }> => {
    this.sent.push({ type, payload: payload as Record<string, unknown>, targetPeerId: opts.targetPeerId });
    if (this.gate !== null) await this.gate;
    if (type in this.fail) throw this.fail[type];
    return { kind: 'ack', result: undefined };
  };
  of(type: string): Sent[] {
    return this.sent.filter((s) => s.type === type);
  }
}

/** A fix that waits for the test; `abort` shows what the session did with the signal. */
class FakeLocate {
  readonly calls: AbortSignal[] = [];
  private readonly waiting: ((o: LocateOutcome) => void)[] = [];
  fn = (signal: AbortSignal): Promise<LocateOutcome> => {
    this.calls.push(signal);
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      signal.addEventListener('abort', () => {
        resolve({ ok: false, reason: 'timeout' });
      });
    });
  };
  answer(outcome: LocateOutcome, index = 0): void {
    this.waiting[index]?.(outcome);
  }
}

/** A server envelope as the bus carries it (the frame was validated before it got there). */
function srv(type: string, payload: unknown, extra: { senderId?: string } = {}): never {
  return { id: '0190a5c2-7e00-7000-8000-0000000000a0', type, payload, timestamp: 1, ...extra } as never;
}

const roles = new Map<string, { name: string; role: string }>();
let bus: EventBus;
let client: FakeClient;
let locate: FakeLocate;
let clock: ManualClock;
let session: GeoSession;
let ids = 0;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function make(): GeoSession {
  return new GeoSession({
    bus,
    client: client as unknown as GeoPort,
    env: {
      selfId: () => ME,
      nameOf: (id) => roles.get(id)?.name ?? null,
      isPresenterLevel: (id) => ['host', 'presenter'].includes(roles.get(id)?.role ?? ''),
    },
    locate: locate.fn,
    clock,
    newRequestId: () => rid(++ids),
  });
}

beforeEach(() => {
  ids = 0;
  roles.clear();
  roles.set(ME, { name: 'Ada', role: 'presenter' });
  roles.set(BO, { name: 'Bo', role: 'guest' });
  roles.set(CY, { name: 'Cy', role: 'host' });
  roles.set(DI, { name: 'Di', role: 'presenter' });
  bus = createEventBus();
  client = new FakeClient();
  locate = new FakeLocate();
  clock = new ManualClock();
  session = make();
});
afterEach(() => {
  session.dispose();
});

/** `null` as sender: a frame without `senderId`. */
const grant = (requestId: string, position: unknown, senderId: string | null = BO): void => {
  bus.emit('geo.grant', srv('geo.grant', { requestId, position }, senderId === null ? {} : { senderId }));
};
const deny = (requestId: string, reason: GeoDenyReason, senderId: string | null = BO): void => {
  bus.emit('geo.deny', srv('geo.deny', { requestId, reason }, senderId === null ? {} : { senderId }));
};
const ask = (requestId: string, senderId: string | null = CY): void => {
  bus.emit('geo.request', srv('geo.request', { requestId }, senderId === null ? {} : { senderId }));
};

describe('requester', () => {
  it('sends geo.request to the one peer with a UUIDv7 and shows a waiting card; the wait has a timer of its own', async () => {
    const r = await session.request(BO);
    expect(r).toEqual({ ok: true, requestId: rid(1) });
    expect(client.sent).toEqual([{ type: 'geo.request', payload: { requestId: rid(1) }, targetPeerId: BO }]);
    expect(session.snapshot().outgoing).toEqual([{ requestId: rid(1), targetId: BO, targetName: 'Bo', status: 'waiting' }]);
    expect(clock.pending).toBe(1);
  });

  it('asking the same peer again while it waits sends nothing and returns the open request', async () => {
    await session.request(BO);
    expect(await session.request(BO)).toEqual({ ok: true, requestId: rid(1) });
    expect(client.of('geo.request')).toHaveLength(1);
  });

  it('is refused before anything is sent: not presenter-level, oneself, a peer that is not in the room', async () => {
    roles.set(ME, { name: 'Ada', role: 'guest' });
    expect(await session.request(BO)).toEqual({ ok: false, code: 'auth.forbidden' });
    roles.set(ME, { name: 'Ada', role: 'host' });
    expect(await session.request(ME)).toEqual({ ok: false, code: 'peer.self_target' });
    expect(await session.request('0190a5c2-7e00-7000-8000-0000000000ff')).toEqual({ ok: false, code: 'peer.not_found' });
    expect(client.sent).toEqual([]);
    expect(session.snapshot().outgoing).toEqual([]);
  });

  it('a request the hub refuses leaves no card and reports the code and the retry hint', async () => {
    client.fail['geo.request'] = new SignalingRequestError('rate.limited', 'slow down', { code: 'rate.limited', message: 'x', retryAfterMs: 4000 });
    expect(await session.request(BO)).toEqual({ ok: false, code: 'rate.limited', retryAfterMs: 4000 });
    expect(session.snapshot().outgoing).toEqual([]);
    expect(clock.pending).toBe(0); // the wait timer went with the card
    client.fail['geo.request'] = new Error('boom');
    expect(await session.request(BO)).toEqual({ ok: false, code: 'internal' });
  });

  it('the grant of the asked peer shows the position (only the declared members), and the card stops waiting', async () => {
    await session.request(BO);
    grant(rid(1), { ...POS, extra: 'x', lat: 45.5 });
    expect(session.snapshot().outgoing[0]).toEqual({ requestId: rid(1), targetId: BO, targetName: 'Bo', status: 'granted', position: POS });
    expect(clock.pending).toBe(0);
  });

  it('identity is the envelope: a grant or denial from another peer, an unknown id, a frame without sender, or a second answer changes nothing', async () => {
    await session.request(BO);
    grant(rid(1), POS, CY); // not the asked peer
    deny(rid(1), 'denied', CY);
    grant(rid(9), POS, BO); // never asked
    grant(rid(1), POS, null);
    deny(rid(1), 'denied', null);
    expect(session.snapshot().outgoing[0]?.status).toBe('waiting');
    grant(rid(1), POS, BO);
    grant(rid(1), { ...POS, lat: 1 }, BO); // answered once
    deny(rid(1), 'denied', BO);
    expect(session.snapshot().outgoing[0]).toMatchObject({ status: 'granted', position: POS });
  });

  it('a position that breaks the ranges, or a wrapper this client cannot open, is unreadable and no position is kept', async () => {
    await session.request(BO);
    await session.request(CY);
    grant(rid(1), { ...POS, lat: 91 });
    grant(rid(2), { enc: 'A256GCM', iv: 'x'.repeat(16), ct: 'y'.repeat(30) }, CY); // sealed, and this room has no key: nothing opens it
    expect(session.snapshot().outgoing.map((c) => [c.status, c.position])).toEqual([['unreadable', undefined], ['unreadable', undefined]]);
  });

  it.each(['denied', 'unavailable', 'timeout'] as const)('geo.deny{%s} ends the wait with that reason', async (reason) => {
    await session.request(BO);
    deny(rid(1), reason);
    expect(session.snapshot().outgoing[0]?.status).toBe(reason);
    expect(session.snapshot().outgoing[0]?.position).toBeUndefined();
  });

  it('nobody answers: the card expires after the hub TTL plus the margin, not before', async () => {
    await session.request(BO);
    clock.advance(GEO_REQUEST_TTL_MS);
    expect(session.snapshot().outgoing[0]?.status).toBe('waiting');
    clock.advance(GEO_WAIT_MS - GEO_REQUEST_TTL_MS);
    expect(session.snapshot().outgoing[0]?.status).toBe('expired');
  });

  it('the asked peer leaves: the card says so; an answered card is left as it is', async () => {
    await session.request(BO);
    await session.request(CY);
    grant(rid(2), POS, CY);
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: BO, reason: 'left' }));
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: CY, reason: 'left' }));
    expect(session.snapshot().outgoing.map((c) => c.status)).toEqual(['left', 'granted']);
    expect(clock.pending).toBe(0);
  });

  it('dismissing a card forgets the position; a later answer for it is ignored', async () => {
    await session.request(BO);
    grant(rid(1), POS);
    session.dismiss(rid(1));
    expect(session.snapshot().outgoing).toEqual([]);
    grant(rid(1), POS);
    expect(session.snapshot().outgoing).toEqual([]);
    session.dismiss(rid(1)); // idempotent
  });

  it('a card that still waits cannot be dismissed (its answer would be ignored and the position lost); once answered it can', async () => {
    await session.request(BO);
    session.dismiss(rid(1));
    expect(session.snapshot().outgoing).toHaveLength(1);
    expect(clock.pending).toBe(1);
    grant(rid(1), POS); // the answer still finds its card
    expect(session.snapshot().outgoing[0]?.status).toBe('granted');
    session.dismiss(rid(1));
    expect(session.snapshot().outgoing).toEqual([]);
  });

  it('keeps at most GEO_OUTGOING_MAX cards: answered ones go first and a waiting one keeps its timer', async () => {
    const peers: string[] = [];
    for (let i = 0; i < GEO_OUTGOING_MAX + 2; i++) {
      const id = `0190a5c2-7e00-7000-8000-0000000a${String(i).padStart(4, '0')}`;
      roles.set(id, { name: `P${String(i)}`, role: 'guest' });
      peers.push(id);
    }
    await session.request(peers[0] as string); // waiting, the oldest
    for (const p of peers.slice(1, GEO_OUTGOING_MAX)) await session.request(p);
    deny(rid(2), 'denied', peers[1] ?? ''); // an answered card among the waiting ones
    await session.request(peers[GEO_OUTGOING_MAX] as string);
    const cards = session.snapshot().outgoing;
    expect(cards).toHaveLength(GEO_OUTGOING_MAX);
    expect(cards.some((c) => c.requestId === rid(2))).toBe(false); // the answered one made room
    expect(cards[0]?.targetId).toBe(peers[0]); // the oldest waiting one is still there
    expect(clock.pending).toBe(GEO_OUTGOING_MAX); // one timer per waiting card, none left over
  });
});

describe('target', () => {
  it('a request becomes a prompt and reads NOTHING from the browser by itself', () => {
    ask(rid(1));
    expect(session.snapshot().incoming).toEqual([{ requestId: rid(1), requesterId: CY, requesterName: 'Cy', state: 'asking' }]);
    expect(locate.calls).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  it('allow reads one fix and answers the ASKER (the envelope sender) with the position, then the prompt is gone', async () => {
    ask(rid(1));
    const answer = session.allow(rid(1));
    expect(session.snapshot().incoming[0]?.state).toBe('locating');
    locate.answer({ ok: true, position: POS });
    expect(await answer).toEqual({ ok: true, sent: 'grant' });
    expect(client.sent).toEqual([{ type: 'geo.grant', payload: { requestId: rid(1), position: POS }, targetPeerId: CY }]);
    expect(session.snapshot().incoming).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it.each(['denied', 'unavailable', 'timeout'] as const)('the browser says %s: geo.deny with that reason and no position', async (reason) => {
    ask(rid(1));
    const answer = session.allow(rid(1));
    locate.answer({ ok: false, reason });
    expect(await answer).toEqual({ ok: true, sent: 'deny', reason });
    expect(client.sent).toEqual([{ type: 'geo.deny', payload: { requestId: rid(1), reason }, targetPeerId: CY }]);
  });

  it('decline sends geo.deny{denied} without touching the browser', async () => {
    ask(rid(1));
    expect(await session.decline(rid(1))).toEqual({ ok: true, sent: 'deny', reason: 'denied' });
    expect(client.sent).toEqual([{ type: 'geo.deny', payload: { requestId: rid(1), reason: 'denied' }, targetPeerId: CY }]);
    expect(locate.calls).toEqual([]);
    expect(session.snapshot().incoming).toEqual([]);
  });

  it('declining while the browser is still working stops that fix and nothing but the denial is sent', async () => {
    ask(rid(1));
    const shared = session.allow(rid(1));
    const declined = session.decline(rid(1));
    expect(locate.calls[0]?.aborted).toBe(true);
    expect(await declined).toEqual({ ok: true, sent: 'deny', reason: 'denied' });
    expect(await shared).toEqual({ ok: false, code: 'geo.expired' });
    expect(client.sent.map((s) => s.type)).toEqual(['geo.deny']);
  });

  it('the same request id is acted on once: while it waits, after it was answered, and from anybody', async () => {
    ask(rid(1));
    ask(rid(1));
    expect(session.snapshot().incoming).toHaveLength(1);
    await session.decline(rid(1));
    ask(rid(1)); // replayed after the answer
    ask(rid(1), DI);
    expect(session.snapshot().incoming).toEqual([]);
    expect(client.sent).toHaveLength(1);
  });

  it('remembers a bounded number of ids: the oldest one is forgotten after GEO_SEEN_MAX newer requests', () => {
    for (let i = 1; i <= GEO_SEEN_MAX; i++) ask(rid(i)); // each replaces the unanswered prompt of the same asker
    ask(rid(1)); // still remembered
    expect(session.snapshot().incoming.map((e) => e.requestId)).toEqual([rid(GEO_SEEN_MAX)]);
    ask(rid(GEO_SEEN_MAX + 1)); // one more id: the oldest (1) is dropped from the memory
    ask(rid(1));
    expect(session.snapshot().incoming.map((e) => e.requestId)).toEqual([rid(1)]);
  });

  it('a second click while it works, or after it ended, sends nothing more', async () => {
    ask(rid(1));
    const first = session.allow(rid(1));
    expect(await session.allow(rid(1))).toEqual({ ok: false, code: 'geo.expired' });
    locate.answer({ ok: true, position: POS });
    await first;
    expect(await session.allow(rid(1))).toEqual({ ok: false, code: 'geo.expired' });
    expect(await session.decline(rid(1))).toEqual({ ok: false, code: 'geo.expired' });
    expect(client.sent).toHaveLength(1);
  });

  it('ignores a sender that is not presenter-level, unknown, absent or oneself', () => {
    ask(rid(1), BO); // a guest
    ask(rid(2), '0190a5c2-7e00-7000-8000-0000000000ff'); // not in the room
    ask(rid(3), null);
    ask(rid(4), ME);
    expect(session.snapshot().incoming).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  it('the asker is the envelope sender, whatever the payload says', () => {
    bus.emit('geo.request', srv('geo.request', { requestId: rid(1), requesterId: DI }, { senderId: CY }));
    expect(session.snapshot().incoming[0]?.requesterId).toBe(CY);
  });

  it('the prompt ends with the hub TTL: nothing is read and nothing is sent after it', async () => {
    ask(rid(1));
    clock.advance(GEO_REQUEST_TTL_MS);
    expect(session.snapshot().incoming).toEqual([]);
    expect(await session.allow(rid(1))).toEqual({ ok: false, code: 'geo.expired' });
    expect(locate.calls).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  it('the TTL ends a fix in progress: it is aborted and its position is never sent', async () => {
    ask(rid(1));
    const answer = session.allow(rid(1));
    clock.advance(GEO_REQUEST_TTL_MS);
    expect(locate.calls[0]?.aborted).toBe(true);
    expect(await answer).toEqual({ ok: false, code: 'geo.expired' });
    locate.answer({ ok: true, position: POS }); // too late
    await flush();
    expect(client.sent).toEqual([]);
  });

  it('the asker leaves: its prompt goes and a fix in progress is aborted', async () => {
    ask(rid(1));
    ask(rid(2), DI);
    const answer = session.allow(rid(1));
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: CY, reason: 'left' }));
    expect(locate.calls[0]?.aborted).toBe(true);
    expect(await answer).toEqual({ ok: false, code: 'geo.expired' });
    expect(session.snapshot().incoming.map((e) => e.requesterId)).toEqual([DI]);
    expect(client.sent).toEqual([]);
  });

  it('at most GEO_INCOMING_MAX prompts: the next one is declined at once, so the asker is not left waiting', async () => {
    for (let i = 0; i < GEO_INCOMING_MAX; i++) {
      const id = `0190a5c2-7e00-7000-8000-0000000b${String(i).padStart(4, '0')}`;
      roles.set(id, { name: `A${String(i)}`, role: 'presenter' });
      ask(rid(i + 1), id);
    }
    expect(session.snapshot().incoming).toHaveLength(GEO_INCOMING_MAX);
    ask(rid(100), DI);
    await flush();
    expect(session.snapshot().incoming).toHaveLength(GEO_INCOMING_MAX);
    expect(client.sent).toEqual([{ type: 'geo.deny', payload: { requestId: rid(100), reason: 'denied' }, targetPeerId: DI }]);
  });

  it('a newer request of the same asker replaces its unanswered prompt', () => {
    ask(rid(1));
    ask(rid(2));
    expect(session.snapshot().incoming.map((e) => e.requestId)).toEqual([rid(2)]);
    expect(client.sent).toEqual([]);
  });

  it('a newer request of an asker whose prompt is being answered is declined AT ONCE (the asker is not left waiting) and the first one goes on', async () => {
    ask(rid(1));
    const answer = session.allow(rid(1)); // the browser is working
    ask(rid(2));
    await flush();
    expect(client.sent).toEqual([{ type: 'geo.deny', payload: { requestId: rid(2), reason: 'denied' }, targetPeerId: CY }]);
    expect(session.snapshot().incoming.map((e) => e.requestId)).toEqual([rid(1)]);
    locate.answer({ ok: true, position: POS });
    expect(await answer).toEqual({ ok: true, sent: 'grant' });
    expect(client.of('geo.grant')).toEqual([{ type: 'geo.grant', payload: { requestId: rid(1), position: POS }, targetPeerId: CY }]);
    ask(rid(2)); // and the declined id is not acted on again
    expect(session.snapshot().incoming).toEqual([]);
  });

  it('prompts keep their order: the oldest first', () => {
    ask(rid(1), CY);
    ask(rid(2), DI);
    expect(session.snapshot().incoming.map((e) => e.requesterName)).toEqual(['Cy', 'Di']);
  });

  it('a position that cannot be sent (the codec could not seal it, no connection) is not sent in clear: the failure is reported and the prompt is gone', async () => {
    ask(rid(1));
    client.fail['geo.grant'] = new Error('seal failed');
    const answer = session.allow(rid(1));
    locate.answer({ ok: true, position: POS });
    expect(await answer).toEqual({ ok: false, code: 'internal' });
    expect(client.of('geo.grant')).toHaveLength(1); // the one attempt went through the client (whose codec seals or throws), none behind its back
    expect(session.snapshot().incoming).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it('a grant the hub refuses (the request expired there) reports the code and the prompt is gone', async () => {
    ask(rid(1));
    client.fail['geo.grant'] = new SignalingRequestError('geo.no_pending_request', 'none');
    const answer = session.allow(rid(1));
    locate.answer({ ok: true, position: POS });
    expect(await answer).toEqual({ ok: false, code: 'geo.no_pending_request' });
    expect(session.snapshot().incoming).toEqual([]);
  });
});

describe('ends', () => {
  it('a change of room drops what belonged to the old one; the first joined does not', async () => {
    const joined = (roomId: string): void => {
      bus.emit('room.joined', srv('room.joined', { roomId }));
    };
    joined('room-1');
    await session.request(BO);
    ask(rid(50), CY);
    joined('room-1'); // the same room again (a re-join): kept
    expect(session.snapshot().outgoing).toHaveLength(1);
    expect(session.snapshot().incoming).toHaveLength(1);
    joined('room-1/breakout-1');
    expect(session.snapshot()).toEqual({ incoming: [], outgoing: [] });
    expect(clock.pending).toBe(0);
  });

  it.each([
    [
      'room.exit',
      () => {
        bus.emit('room.exit', { reason: 'user' });
      },
    ],
    [
      'session.kicked',
      () => {
        bus.emit('session.kicked', srv('session.kicked', { reason: 'kicked' }));
      },
    ],
    [
      'signaling closed',
      () => {
        bus.emit('signaling.state', { state: 'closed' });
      },
    ],
  ])('%s releases everything: listeners, timers, the fix in progress and every position', async (_n, end) => {
    const before = bus.listenerCount('geo.grant');
    await session.request(BO);
    grant(rid(1), POS);
    await session.request(CY);
    ask(rid(60), DI);
    const answer = session.allow(rid(60));
    end();
    expect(locate.calls[0]?.aborted).toBe(true);
    expect(await answer).toEqual({ ok: false, code: 'geo.expired' });
    expect(session.snapshot()).toEqual({ incoming: [], outgoing: [] });
    expect(clock.pending).toBe(0);
    expect(bus.listenerCount('geo.grant')).toBe(before - 1);
    expect(bus.listenerCount('geo.request')).toBe(0);
    ask(rid(61), DI); // nobody listens
    expect(session.snapshot().incoming).toEqual([]);
    expect(await session.request(BO)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(client.of('geo.grant')).toEqual([]);
  });

  it('dispose is idempotent and notifies subscribers once with the empty state', async () => {
    let calls = 0;
    session.subscribe(() => {
      calls++;
    });
    await session.request(BO);
    const base = calls;
    session.dispose();
    session.dispose();
    expect(calls).toBe(base + 1);
  });

  it('subscribers get a new snapshot object on every change and the same one otherwise', async () => {
    const seen: unknown[] = [];
    const off = session.subscribe(() => seen.push(session.snapshot()));
    const first = session.snapshot();
    expect(session.snapshot()).toBe(first);
    await session.request(BO);
    expect(seen.length).toBeGreaterThan(0);
    expect(session.snapshot()).not.toBe(first);
    off();
  });
});

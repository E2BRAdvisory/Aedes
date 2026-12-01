import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus, type SignalingState } from '../core/events/EventBus';
import type { RequestResponse } from '../core/signaling/ack';
import type { CloseInfo } from '../core/signaling/SignalingClient';
import type { BreakoutMoveOrder, RoomJoin } from '../core/signaling/protocol.gen';
import { bindStores } from '../store/bindings';
import { breakoutStore } from '../store/breakoutStore';
import { moderationStore } from '../store/moderationStore';
import { roomStore } from '../store/roomStore';
import { joined, peerInfo, srv } from '../store/testing';
import {
  BREAKOUT_TICKET_KEY_PREFIX,
  MOVE_ANSWER_WAIT_MS,
  RoomFlow,
  createTicketStorage,
  isFamilyRoomId,
  isTicketDenial,
  peerMediaFor,
  type BreakoutPorts,
  type FlowClient,
  type FlowPorts,
  type MoveNotice,
  type TicketBacking,
} from './roomFlow';

const MAIN = 'demo';
const SUB1 = 'demo~b1-0123456789ab';
const SUB2 = 'demo~b2-ba9876543210';
const NOW = 1_794_825_600_000;
const FAR = NOW + 12 * 3_600_000;

class MemoryStorage implements TicketBacking {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const order = (over: Partial<BreakoutMoveOrder> = {}): BreakoutMoveOrder => ({ roomId: SUB1, roomName: 'Room 1', isMain: false, reason: 'host', ticket: 'jwt.one', expiresAt: FAR, ...over });

describe('breakout tickets (sessionStorage)', () => {
  it('keeps the latest ticket of a family under aedes.bo.<main>, and gives it back as stored', () => {
    const backing = new MemoryStorage();
    const tickets = createTicketStorage(backing);
    expect(tickets.get(MAIN)).toBeNull();
    tickets.set(MAIN, { roomId: SUB1, ticket: 'jwt.one', expiresAt: FAR });
    expect(BREAKOUT_TICKET_KEY_PREFIX).toBe('aedes.bo.');
    expect([...backing.map.keys()]).toEqual(['aedes.bo.demo']);
    expect(tickets.get(MAIN)).toEqual({ roomId: SUB1, ticket: 'jwt.one', expiresAt: FAR });
    expect(tickets.get('other')).toBeNull(); // another family has its own key
    tickets.set(MAIN, { roomId: SUB2, ticket: 'jwt.two', expiresAt: FAR });
    expect(tickets.get(MAIN)?.roomId).toBe(SUB2);
    tickets.clear(MAIN);
    expect(tickets.get(MAIN)).toBeNull();
    expect(backing.map.size).toBe(0);
  });

  it('refuses what is not a ticket of this family: another room, garbage, an empty or oversized token, a bad time', () => {
    const backing = new MemoryStorage();
    const tickets = createTicketStorage(backing);
    const put = (value: unknown): void => {
      backing.map.set('aedes.bo.demo', typeof value === 'string' ? value : JSON.stringify(value));
    };
    for (const bad of [
      'not json',
      '[]',
      'null',
      { roomId: 'other~b1-0123456789ab', ticket: 't', expiresAt: 1 },
      { roomId: 'demo~b21-0123456789ab', ticket: 't', expiresAt: 1 },
      { roomId: 'demo~b1-0123456789AB', ticket: 't', expiresAt: 1 },
      { roomId: SUB1, ticket: '', expiresAt: 1 },
      { roomId: SUB1, ticket: 'x'.repeat(2049), expiresAt: 1 },
      { roomId: SUB1, ticket: 't', expiresAt: -1 },
      { roomId: SUB1, ticket: 't', expiresAt: 'soon' },
      { roomId: 5, ticket: 't', expiresAt: 1 },
    ]) {
      put(bad);
      expect(tickets.get(MAIN), JSON.stringify(bad)).toBeNull();
    }
  });

  it('never throws: blocked storage, a full storage', () => {
    const none = createTicketStorage(null);
    none.set(MAIN, { roomId: SUB1, ticket: 't', expiresAt: 1 });
    expect(none.get(MAIN)).toBeNull();
    none.clear(MAIN);
    const broken = createTicketStorage({
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    });
    expect(() => {
      broken.set(MAIN, { roomId: SUB1, ticket: 't', expiresAt: 1 });
      broken.clear(MAIN);
    }).not.toThrow();
    expect(broken.get(MAIN)).toBeNull();
  });

  it('isFamilyRoomId: the main room and its sub-rooms n=1..20, nothing else', () => {
    expect(isFamilyRoomId(MAIN, MAIN)).toBe(true);
    expect(isFamilyRoomId(MAIN, SUB1)).toBe(true);
    expect(isFamilyRoomId(MAIN, 'demo~b20-0123456789ab')).toBe(true);
    for (const bad of ['demo~b0-0123456789ab', 'demo~b21-0123456789ab', 'demo~b1-0123456789a', 'demox~b1-0123456789ab', 'other~b1-0123456789ab', 'demo~b1-0123456789ab/x', '', 'demo~b01-0123456789ab']) {
      expect(isFamilyRoomId(MAIN, bad), bad).toBe(false);
    }
  });

  it('isTicketDenial names exactly unauthorized + breakout_ticket', () => {
    expect(isTicketDenial({ reason: 'unauthorized', detail: 'breakout_ticket' })).toBe(true);
    expect(isTicketDenial({ reason: 'unauthorized', detail: 'login_required' })).toBe(false);
    expect(isTicketDenial({ reason: 'full', detail: 'breakout_ticket' })).toBe(false);
    expect(isTicketDenial({ reason: 'unauthorized' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------

class FakeClient implements FlowClient {
  state: SignalingState = 'idle';
  closeInfo: CloseInfo | null = null;
  joins: { payload: RoomJoin; roomId: string; resolve(r: RequestResponse<'room.join'>): void; reject(e: unknown): void }[] = [];
  constructor(private readonly bus: EventBus) {}
  connect(): void {
    if (this.state === 'idle' || this.state === 'closed') this.state = 'connecting';
  }
  restart(): void {
    this.state = 'connecting';
  }
  leave(): Promise<void> {
    return Promise.resolve();
  }
  request(_type: 'room.join', payload: RoomJoin, options: { roomId: string }): Promise<RequestResponse<'room.join'>> {
    return new Promise((resolve, reject) => {
      this.joins.push({ payload, roomId: options.roomId, resolve, reject });
    });
  }
  open(): void {
    this.state = 'open';
    this.bus.emit('signaling.state', { state: 'open' });
  }
  setState(state: SignalingState): void {
    this.state = state;
    this.bus.emit('signaling.state', { state });
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
const answer = (message: unknown): RequestResponse<'room.join'> => ({ kind: 'typed', message } as never);

describe('RoomFlow: breakout migration', () => {
  let bus: EventBus;
  let client: FakeClient;
  let flow: RoomFlow;
  let backing: MemoryStorage;
  let notices: MoveNotice[];
  let aborted: number;
  let dropped: { running: readonly string[]; finished: readonly string[] }[];
  let released: number;
  let selfName: string | undefined;
  let unbind: () => void;
  let tickets: ReturnType<typeof createTicketStorage>;
  let ended: string[];
  let timerFns: (() => void)[];
  const request = { roomId: MAIN, name: 'Ada', audio: false, video: false, durationSec: 3600, notify: false };

  const joinedOf = (roomId: string, over: { resumed?: boolean } = {}): ReturnType<typeof srv<'room.joined'>> =>
    srv('room.joined', joined(roomId, peerInfo('me'), [], { mainRoomId: MAIN, ...over }));

  /** The room joined on the first answer (the flow is `joined` in the main room). */
  const reachJoined = async (): Promise<void> => {
    const outcome = flow.join(request, 'pw');
    client.open();
    await flush();
    expect(client.joins).toHaveLength(1);
    bus.emit('room.joined', joinedOf(MAIN));
    client.joins[0]?.resolve(answer(joinedOf(MAIN)));
    await expect(outcome).resolves.toEqual({ kind: 'accepted' });
    client.joins.length = 0;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    roomStore.getState().resetRoom();
    moderationStore.getState().reset();
    breakoutStore.getState().reset();
    bus = createEventBus();
    unbind = bindStores(bus);
    client = new FakeClient(bus);
    backing = new MemoryStorage();
    tickets = createTicketStorage(backing);
    notices = [];
    ended = [];
    aborted = 0;
    dropped = [];
    released = 0;
    selfName = 'Ada (renamed)';
    timerFns = [];
    const breakout: BreakoutPorts = {
      tickets,
      snapshotTransfers: () => ({ running: Array.from({ length: aborted }, (_, i) => `run${String(i)}`), finished: ['done0'] }),
      dropTransfers: (snapshot) => {
        dropped.push(snapshot);
      },
      releaseRoom: () => {
        released++;
      },
      selfName: () => selfName,
      notify: (n) => {
        notices.push(n);
      },
      toLocalTime: (ms) => ms,
      now: () => Date.now(),
    };
    const ports: FlowPorts = {
      bus,
      client,
      prepare: () => undefined,
      buildJoin: (r, password) => ({
        displayName: r.name ?? '',
        clientUuid: 'u-1234567',
        media: peerMediaFor(r, { hasAudio: true, hasVideo: true, micOn: true, camOn: true, screenOn: false }),
        client: {},
        ...(password === undefined ? {} : { password }),
        ...(r.durationSec === undefined ? {} : { durationSec: r.durationSec }),
        ...(r.notify === undefined ? {} : { notify: r.notify }),
      }),
      beforeLeave: () => Promise.resolve(),
      onEnded: (reason) => {
        ended.push(reason);
      },
      teardown: () => undefined,
      breakout,
      timers: {
        setTimeout: (fn, ms) => {
          timerFns.push(fn);
          return setTimeout(fn, ms);
        },
        clearTimeout: (h) => {
          clearTimeout(h as ReturnType<typeof setTimeout>);
        },
      },
    };
    flow = new RoomFlow(ports);
  });
  afterEach(() => {
    flow.dispose();
    unbind();
    vi.useRealTimers();
  });

  describe('a move ordered by the server', () => {
    it('is a room.join of the sub-room with the ticket on the same connection, with the live name and media, and no password', async () => {
      await reachJoined();
      aborted = 0;
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(client.joins).toHaveLength(1);
      const hop = client.joins[0];
      expect(hop?.roomId).toBe(SUB1);
      expect(hop?.payload.breakoutTicket).toBe('jwt.one');
      expect(hop?.payload).not.toHaveProperty('password'); // a ticket bypasses it, and the password has no business in a sub-room
      expect(hop?.payload.displayName).toBe('Ada (renamed)');
      expect(hop?.payload.media).toMatchObject({ audio: true, video: true }); // the live state, not the prejoin parameters
      expect(hop?.payload).not.toHaveProperty('durationSec');
      expect(hop?.payload.notify).toBe(false); // the choice of the link about the alert holds
      // nothing is torn down before the answer: the old room still works, the flow stays joined
      expect(flow.phase).toBe('joined');
      expect(roomStore.getState().connection).toBe('joined');
      expect(breakoutStore.getState().migration).toEqual({ status: 'moving', roomName: 'Room 1', isMain: false, reason: 'host' });
      // the ticket is kept at once, for a reload or a connection that cannot be resumed
      expect(tickets.get(MAIN)).toEqual({ roomId: SUB1, ticket: 'jwt.one', expiresAt: FAR });

      bus.emit('room.joined', joinedOf(SUB1));
      hop?.resolve(answer(joinedOf(SUB1)));
      await flush();
      expect(flow.phase).toBe('joined');
      expect(roomStore.getState().roomId).toBe(SUB1);
      expect(breakoutStore.getState().migration.status).toBe('idle');
      expect(notices).toEqual([{ kind: 'moved', roomName: 'Room 1', isMain: false, reason: 'host' }]);
      expect(client.joins).toHaveLength(1); // one join per move
      expect(tickets.get(MAIN)?.roomId).toBe(SUB1); // kept: a reload goes back to the sub-room
    });

    it('cancels the file transfers that were running only once the move has succeeded, forgets the finished ones too, and says so', async () => {
      await reachJoined();
      aborted = 2;
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(dropped).toEqual([]); // the move is not over: a refusal must not cost the transfers
      expect(notices).toEqual([]);
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      expect(dropped).toEqual([{ running: ['run0', 'run1'], finished: ['done0'] }]);
      expect(notices).toEqual([
        { kind: 'moved', roomName: 'Room 1', isMain: false, reason: 'host' },
        { kind: 'transfers_aborted', count: 2 },
      ]);
    });

    it('a refused move keeps the transfers (nothing cancelled, nothing forgotten, nothing said)', async () => {
      await reachJoined();
      aborted = 1;
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.denied', srv('room.denied', { reason: 'full' }));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: { reason: 'full' } }));
      await flush();
      expect(dropped).toEqual([]);
      expect(notices).toEqual([{ kind: 'refused', roomName: 'Room 1', reason: 'full', code: null }]);
    });

    it('a return to the main room is a join of the main room with the main ticket', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      notices.length = 0;
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: MAIN, roomName: MAIN, isMain: true, reason: 'closed', ticket: 'jwt.main' })));
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(MAIN);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.main');
      bus.emit('room.joined', joinedOf(MAIN));
      client.joins[1]?.resolve(answer(joinedOf(MAIN)));
      await flush();
      expect(notices).toEqual([{ kind: 'moved', roomName: MAIN, isMain: true, reason: 'closed' }]);
    });

    it('ignores an order for the room the user is in, for a room of another family, and the same order twice while it is being carried out', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: MAIN, isMain: true, ticket: 'jwt.main' })));
      expect(client.joins).toHaveLength(0);
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: 'other~b1-0123456789ab' })));
      expect(client.joins).toHaveLength(0);
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.main'); // only the order of this family was kept
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('breakout.move', srv('breakout.move', order())); // a buffered copy replayed after a resume
      expect(client.joins).toHaveLength(1);
    });

    it('an order for another room that arrives during a move waits for it, then is carried out', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: SUB2, roomName: 'Room 2', ticket: 'jwt.two' })));
      expect(client.joins).toHaveLength(1); // never two joins on the wire
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB2);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.two');
    });

    it('the ticket of the move is refused while a NEWER order waits: the newer one is carried out (with its own ticket, kept in storage), not the main room', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: SUB2, roomName: 'Room 2', ticket: 'jwt.two' })));
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.two');
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB2);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.two');
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.two'); // only the refused ticket was forgotten
      expect(breakoutStore.getState().migration).toMatchObject({ status: 'moving', roomName: 'Room 2' });
      bus.emit('room.joined', joinedOf(SUB2));
      client.joins[1]?.resolve(answer(joinedOf(SUB2)));
      await flush();
      expect(notices).toEqual([{ kind: 'moved', roomName: 'Room 2', isMain: false, reason: 'host' }]);
      expect(flow.phase).toBe('joined');
    });

    it('a newer ticket for the SAME room replaces the refused one in storage, and is tried instead of falling back', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('breakout.move', srv('breakout.move', order({ ticket: 'jwt.one-b' }))); // same room, a fresh ticket (the hub keeps one per member)
      expect(client.joins).toHaveLength(1);
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB1);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.one-b');
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.one-b');
    });

    it('a refused ticket does not erase the ticket of a newer order that already replaced it in storage, from a sub-room either', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      client.joins.length = 0;
      notices.length = 0;
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: SUB2, roomName: 'Room 2', ticket: 'jwt.two' })));
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: MAIN, roomName: MAIN, isMain: true, reason: 'closed', ticket: 'jwt.main' })));
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(client.joins.map((j) => [j.roomId, j.payload.breakoutTicket])).toEqual([
        [SUB2, 'jwt.two'],
        [MAIN, 'jwt.main'],
      ]);
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.main');
    });

    it('a move refused for another reason while a newer order waits: the newer one goes next (and the loop of a persistent error is not entered)', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: SUB2, roomName: 'Room 2', ticket: 'jwt.two' })));
      bus.emit('room.denied', srv('room.denied', { reason: 'full' }));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: { reason: 'full' } }));
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB2);
      expect(notices).toContainEqual({ kind: 'refused', roomName: 'Room 1', reason: 'full', code: null });
      // a transient error with nothing waiting is NOT retried by itself
      client.joins[1]?.reject({ code: 'client.timeout' });
      await flush();
      expect(client.joins).toHaveLength(2);
    });

    it('an order that comes while the connection is down is carried out after the resume, not before', async () => {
      await reachJoined();
      client.setState('reconnecting');
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(client.joins).toHaveLength(0);
      expect(tickets.get(MAIN)?.roomId).toBe(SUB1);
      // the order of the real client: the welcome is emitted BEFORE the state becomes `open`
      bus.emit('session.welcome', srv('session.welcome', { resumed: true } as never));
      expect(client.joins).toHaveLength(0);
      client.open();
      await flush();
      expect(client.joins).toHaveLength(1);
      expect(client.joins[0]?.roomId).toBe(SUB1);
    });

    it('does nothing in the lobby or before the room is joined, and keeps the ticket', () => {
      void flow.join(request, undefined); // connecting: no room yet
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(client.joins).toHaveLength(0);
      expect(tickets.get(MAIN)?.roomId).toBe(SUB1);
    });

    it('is ignored without the ports of the migration (the prejoin builds none)', async () => {
      flow.dispose();
      const plain = new RoomFlow({ bus, client, prepare: () => undefined, buildJoin: () => ({ displayName: 'x', clientUuid: 'u-1234567', media: peerMediaFor({}, { hasAudio: false, hasVideo: false, micOn: false, camOn: false, screenOn: false }), client: {} }), beforeLeave: () => Promise.resolve(), onEnded: () => undefined, teardown: () => undefined });
      void plain.join(request, undefined);
      client.open();
      await flush();
      bus.emit('room.joined', joinedOf(MAIN));
      client.joins.length = 0;
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(client.joins).toHaveLength(0);
      plain.dispose();
    });
  });

  describe('a move that does not go through', () => {
    it('a refused ticket of a move out of the main room has nowhere to fall back to: no end screen, no second join, the user is told', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(roomStore.getState().connection).toBe('joined'); // not 'denied'
      expect(moderationStore.getState().end).toBeNull();
      expect(flow.phase).toBe('joined');
      expect(client.joins).toHaveLength(1); // a join of the room the user is in would be refused as already joined
      expect(tickets.get(MAIN)).toBeNull(); // the stale ticket is forgotten
      expect(notices).toEqual([{ kind: 'refused', roomName: 'Room 1', reason: 'unauthorized', code: null }]);
      expect(breakoutStore.getState().migration.status).toBe('idle');
    });

    it('a denial of the move for another reason (full family) keeps the user where they are, with no end screen', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.denied', srv('room.denied', { reason: 'full' }));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: { reason: 'full' } }));
      await flush();
      expect(flow.phase).toBe('joined');
      expect(flow.ignored).toBe(0);
      expect(roomStore.getState().connection).toBe('joined');
      expect(moderationStore.getState().end).toBeNull();
      expect(roomStore.getState().deniedReason).toBeNull();
      expect(notices).toEqual([{ kind: 'refused', roomName: 'Room 1', reason: 'full', code: null }]);
      expect(breakoutStore.getState().migration.status).toBe('idle');
      expect(tickets.get(MAIN)).toBeNull(); // not tried again at the next join
      expect(client.joins).toHaveLength(1);
    });

    it('a request that fails (timeout) is reported, and the ticket is kept for the next room.joined', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      client.joins[0]?.reject({ code: 'client.timeout' });
      await flush();
      expect(notices).toEqual([{ kind: 'refused', roomName: 'Room 1', reason: null, code: 'client.timeout' }]);
      expect(flow.phase).toBe('joined');
      expect(tickets.get(MAIN)?.roomId).toBe(SUB1);
      expect(client.joins).toHaveLength(1); // no retry loop
    });

    it('a connection lost with the move on the wire is not an outcome: the push of the new room finishes the move', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' });
      await flush();
      expect(notices).toEqual([]); // nothing was reported
      expect(breakoutStore.getState().migration.status).toBe('moving');
      client.open();
      bus.emit('session.welcome', srv('session.welcome', { resumed: true } as never));
      bus.emit('room.joined', joinedOf(SUB1, { resumed: true }));
      await flush();
      expect(notices).toEqual([{ kind: 'moved', roomName: 'Room 1', isMain: false, reason: 'host' }]);
      expect(breakoutStore.getState().migration.status).toBe('idle');
      expect(client.joins).toHaveLength(1);
    });

    it('a session that could not be resumed comes back in the OLD room (the client replays it): the move is made again from the stored ticket', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' });
      await flush();
      client.open();
      bus.emit('session.welcome', srv('session.welcome', { resumed: false } as never));
      bus.emit('room.joined', joinedOf(MAIN)); // the replay of the room the client was confirmed in
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB1);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.one');
    });

    it('a move in doubt is given up after a while (the user is told, the ticket stays)', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' });
      await flush();
      await vi.advanceTimersByTimeAsync(MOVE_ANSWER_WAIT_MS + 1);
      expect(notices).toEqual([{ kind: 'refused', roomName: 'Room 1', reason: null, code: 'client.timeout' }]);
      expect(breakoutStore.getState().migration.status).toBe('idle');
    });

    it('releases the timer of a move in doubt when the flow ends', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' });
      await flush();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      flow.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('from a sub-room', () => {
    const intoSub = async (): Promise<void> => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      client.joins.length = 0;
      notices.length = 0;
      dropped.length = 0;
    };

    it('a main ticket that is no longer good (the return window is over) falls back to the main room without a ticket, with the password', async () => {
      await intoSub();
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: MAIN, isMain: true, reason: 'closed', ticket: 'jwt.stale' })));
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(MAIN);
      expect(client.joins[1]?.payload).not.toHaveProperty('breakoutTicket');
      expect(roomStore.getState().connection).toBe('joined');
      bus.emit('room.joined', joinedOf(MAIN));
      client.joins[1]?.resolve(answer(joinedOf(MAIN)));
      await flush();
      expect(notices).toEqual([{ kind: 'returned_to_main' }]);
      expect(tickets.get(MAIN)).toBeNull();
    });

    it('a move in doubt (connection lost with it, session not resumed) whose REPLAY of the old sub-room is refused for its ticket goes to the destination with its own ticket, not to the main room', async () => {
      await intoSub(); // confirmed in SUB1 with jwt.one
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: SUB2, roomName: 'Room 2', ticket: 'jwt.two' })));
      expect(client.joins[0]?.roomId).toBe(SUB2);
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' });
      await flush();
      client.open();
      bus.emit('session.welcome', srv('session.welcome', { resumed: false } as never));
      // the client replayed SUB1 with jwt.one; the hub no longer accepts it
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      await flush();
      expect(roomStore.getState().connection).not.toBe('denied');
      expect(moderationStore.getState().end).toBeNull();
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(SUB2);
      expect(client.joins[1]?.payload.breakoutTicket).toBe('jwt.two');
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.two'); // the destination's ticket was not the refused one
      expect(breakoutStore.getState().migration).toMatchObject({ status: 'moving', roomName: 'Room 2' });
      bus.emit('room.joined', joinedOf(SUB2));
      client.joins[1]?.resolve(answer(joinedOf(SUB2)));
      await flush();
      expect(flow.phase).toBe('joined');
      expect(notices).toEqual([{ kind: 'moved', roomName: 'Room 2', isMain: false, reason: 'host' }]);
      expect(client.joins).toHaveLength(2); // never the main room
    });

    it('the fallback lands in the lobby of the main room: the flow follows (lobby) and the old room is released once', async () => {
      await intoSub();
      bus.emit('breakout.move', srv('breakout.move', order({ roomId: MAIN, isMain: true, reason: 'closed', ticket: 'jwt.stale' })));
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 1 }));
      client.joins[1]?.resolve(answer({ type: 'lobby.waiting', payload: {} }));
      await flush();
      expect(flow.phase).toBe('lobby');
      expect(roomStore.getState().connection).toBe('lobby');
      expect(notices).toEqual([]); // nothing "moved": the user waits for the host
      expect(released).toBe(1); // no room.joined will tell the engines: the old room is released
      expect(dropped).toHaveLength(1);
      expect(breakoutStore.getState().migration.status).toBe('idle');
    });
  });

  describe('the first join of a visit with a stored ticket (a reload)', () => {
    it('goes to the room of the ticket, with the ticket and without the password', async () => {
      tickets.set(MAIN, { roomId: SUB1, ticket: 'jwt.stored', expiresAt: FAR });
      const outcome = flow.join(request, 'pw');
      client.open();
      await flush();
      expect(client.joins[0]?.roomId).toBe(SUB1);
      expect(client.joins[0]?.payload.breakoutTicket).toBe('jwt.stored');
      expect(client.joins[0]?.payload).not.toHaveProperty('password');
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await expect(outcome).resolves.toEqual({ kind: 'accepted' });
      expect(flow.phase).toBe('joined');
      expect(client.joins).toHaveLength(1); // the stored ticket is not a reason for a move
    });

    it('a ticket that the server refuses is dropped and the main room is joined without it; the prejoin hears the second answer', async () => {
      tickets.set(MAIN, { roomId: SUB1, ticket: 'jwt.stale', expiresAt: FAR });
      const outcome = flow.join(request, 'pw');
      client.open();
      await flush();
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      client.joins[0]?.resolve(answer({ type: 'room.denied', payload: denial }));
      await flush();
      expect(flow.phase).toBe('joining'); // not 'denied'
      expect(roomStore.getState().connection).not.toBe('denied');
      expect(client.joins).toHaveLength(2);
      expect(client.joins[1]?.roomId).toBe(MAIN);
      expect(client.joins[1]?.payload).not.toHaveProperty('breakoutTicket');
      expect(client.joins[1]?.payload.password).toBe('pw');
      expect(tickets.get(MAIN)).toBeNull();
      bus.emit('room.joined', joinedOf(MAIN));
      client.joins[1]?.resolve(answer(joinedOf(MAIN)));
      await expect(outcome).resolves.toEqual({ kind: 'accepted' });
      expect(notices).toEqual([{ kind: 'returned_to_main' }]);
    });

    it('an expired ticket is not used and is forgotten', async () => {
      tickets.set(MAIN, { roomId: SUB1, ticket: 'jwt.old', expiresAt: NOW - 1 });
      void flow.join(request, undefined);
      client.open();
      await flush();
      expect(client.joins[0]?.roomId).toBe(MAIN);
      expect(client.joins[0]?.payload).not.toHaveProperty('breakoutTicket');
      expect(tickets.get(MAIN)).toBeNull();
    });

    it('the replay of a session that could not be resumed, refused for its ticket, is a join of the main room (not the end screen)', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('room.joined', joinedOf(SUB1));
      client.joins[0]?.resolve(answer(joinedOf(SUB1)));
      await flush();
      client.joins.length = 0;
      notices.length = 0;
      client.setState('reconnecting');
      client.open();
      bus.emit('session.welcome', srv('session.welcome', { resumed: false } as never));
      // the client replayed the sub-room with its ticket, and the server no longer knows it
      const denial = { reason: 'unauthorized', detail: 'breakout_ticket' } as const;
      bus.emit('room.denied', srv('room.denied', denial));
      await flush();
      expect(flow.phase).toBe('reconnecting');
      expect(roomStore.getState().connection).not.toBe('denied');
      expect(moderationStore.getState().end).toBeNull();
      expect(client.joins).toHaveLength(1);
      expect(client.joins[0]?.roomId).toBe(MAIN);
      expect(client.joins[0]?.payload).not.toHaveProperty('breakoutTicket');
      bus.emit('room.joined', joinedOf(MAIN));
      client.joins[0]?.resolve(answer(joinedOf(MAIN)));
      await flush();
      expect(flow.phase).toBe('joined');
      expect(notices).toEqual([{ kind: 'returned_to_main' }]);
    });
  });

  describe('the end of the visit', () => {
    it('leaving on purpose forgets the ticket: the next visit starts from the main room', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      expect(tickets.get(MAIN)).not.toBeNull();
      await flow.leave();
      expect(tickets.get(MAIN)).toBeNull();
      expect(breakoutStore.getState().migration.status).toBe('idle');
    });

    it('a kick or a closed room forgets it too, and a move in flight is dropped', async () => {
      await reachJoined();
      bus.emit('breakout.move', srv('breakout.move', order()));
      bus.emit('session.kicked', srv('session.kicked', { kind: 'kick', banned: false }));
      expect(ended).toEqual(['kick']);
      expect(tickets.get(MAIN)).toBeNull();
      expect(breakoutStore.getState().migration.status).toBe('idle');
      client.joins[0]?.resolve(answer(joinedOf(SUB1))); // a late answer changes nothing
      await flush();
      expect(notices).toEqual([]);
    });

    it('a breakout.ticket of the family is kept, one of another family is not, and neither starts a move', async () => {
      await reachJoined();
      bus.emit('breakout.ticket', srv('breakout.ticket', { roomId: MAIN, ticket: 'jwt.main', expiresAt: FAR }));
      expect(tickets.get(MAIN)).toEqual({ roomId: MAIN, ticket: 'jwt.main', expiresAt: FAR });
      bus.emit('breakout.ticket', srv('breakout.ticket', { roomId: 'other~b1-0123456789ab', ticket: 'jwt.evil', expiresAt: FAR }));
      expect(tickets.get(MAIN)?.ticket).toBe('jwt.main');
      expect(client.joins).toHaveLength(0);
    });
  });

  it('never leaves a ticket in a store, a log line or a notice', async () => {
    const lines: string[] = [];
    flow.dispose();
    const ports: FlowPorts = {
      bus,
      client,
      prepare: () => undefined,
      buildJoin: (r) => ({ displayName: r.name ?? '', clientUuid: 'u-1234567', media: peerMediaFor({}, { hasAudio: false, hasVideo: false, micOn: false, camOn: false, screenOn: false }), client: {} }),
      beforeLeave: () => Promise.resolve(),
      onEnded: () => undefined,
      teardown: () => undefined,
      log: (m) => {
        lines.push(m);
      },
      breakout: { tickets, snapshotTransfers: () => ({ running: [], finished: [] }), dropTransfers: () => undefined, releaseRoom: () => undefined, selfName: () => undefined, notify: (n) => notices.push(n), toLocalTime: (ms) => ms, now: () => Date.now() },
    };
    flow = new RoomFlow(ports);
    await reachJoined();
    bus.emit('breakout.move', srv('breakout.move', order({ ticket: 'SECRET-TICKET-VALUE' })));
    bus.emit('breakout.move', srv('breakout.move', order({ roomId: 'other~b1-0123456789ab', ticket: 'SECRET-TICKET-VALUE' })));
    bus.emit('room.denied', srv('room.denied', { reason: 'full' }));
    const everything = JSON.stringify([lines, notices, roomStore.getState().breakout, breakoutStore.getState(), moderationStore.getState()]);
    expect(everything).not.toContain('SECRET-TICKET-VALUE');
  });
});

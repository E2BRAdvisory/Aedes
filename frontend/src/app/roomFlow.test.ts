import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus, type SignalingState } from '../core/events/EventBus';
import type { RequestResponse } from '../core/signaling/ack';
import type { CloseInfo } from '../core/signaling/SignalingClient';
import type { RoomJoin } from '../core/signaling/protocol.gen';
import { moderationStore } from '../store/moderationStore';
import { roomStore } from '../store/roomStore';
import { joined, peerInfo, srv, welcome } from '../store/testing';
import {
  buildRoomJoin,
  connectionOf,
  endEventOf,
  FLOW_EVENT_TYPES,
  FLOW_PHASES,
  outcomeOfError,
  outcomeOfResponse,
  peerMediaFor,
  releasesMedia,
  JOIN_ANSWER_WAIT_MS,
  LEAVE_FLUSH_MS,
  RoomFlow,
  transition,
  type FlowClient,
  type FlowEffect,
  type FlowEvent,
  type FlowEventType,
  type FlowPhase,
  type FlowPorts,
  type FlowState,
} from './roomFlow';

const at = (phase: FlowPhase, back: FlowState['back'] = null, cause: FlowState['cause'] = null): FlowState => ({ phase, back, cause });
const ev = (type: FlowEventType): FlowEvent => (type === 'ended' ? { type, reason: 'room_closed' } : ({ type }));

/** The whole table, written out: `[phase, event] -> [next phase, effects]`. Every other pair is illegal. */
const EXPECTED: Readonly<Record<FlowPhase, Partial<Record<FlowEventType, [FlowPhase, readonly FlowEffect[]]>>>> = {
  idle: { start: ['connecting', ['connect']], restart: ['connecting', ['restart-session']], open: ['idle', []], lost: ['idle', []], leave: ['left', ['teardown']] },
  connecting: { start: ['connecting', []], open: ['joining', ['join']], lost: ['connecting', []], denied: ['denied', ['end']], ended: ['ended', ['end']], leave: ['left', ['leave-room', 'teardown']] },
  joining: {
    start: ['joining', []],
    open: ['joining', []],
    resumed: ['joining', []],
    joined: ['joined', []],
    waiting: ['lobby', []],
    denied: ['denied', []],
    'join-failed': ['idle', []],
    lost: ['joining', []],
    shutdown: ['joining', []],
    ended: ['ended', ['end']],
    leave: ['left', ['leave-room', 'teardown']],
  },
  lobby: { start: ['lobby', []], waiting: ['lobby', []], joined: ['joined', []], denied: ['denied', []], lost: ['reconnecting', []], shutdown: ['reconnecting', []], ended: ['ended', ['end']], leave: ['left', ['leave-room', 'teardown']] },
  joined: { start: ['joined', []], joined: ['joined', []], waiting: ['lobby', []], lost: ['reconnecting', []], shutdown: ['reconnecting', []], ended: ['ended', ['end']], leave: ['left', ['leave-room', 'teardown']] },
  reconnecting: {
    start: ['reconnecting', []],
    lost: ['reconnecting', []],
    shutdown: ['reconnecting', []],
    resumed: ['joined', []],
    joined: ['joined', []],
    waiting: ['lobby', []],
    denied: ['denied', []],
    'join-failed': ['idle', []],
    ended: ['ended', ['end']],
    leave: ['left', ['leave-room', 'teardown']],
  },
  denied: { start: ['connecting', ['connect']], restart: ['connecting', ['restart-session']], open: ['denied', []], lost: ['denied', []], leave: ['left', ['leave-room', 'teardown']] },
  ended: { start: ['connecting', ['connect']], restart: ['connecting', ['restart-session']], leave: ['left', ['leave-room', 'teardown']] },
  left: {},
};

describe('roomFlow: transition table (02 section 4.1)', () => {
  it('lists every phase and every event of the table', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...FLOW_PHASES].sort());
    for (const phase of FLOW_PHASES) for (const type of Object.keys(EXPECTED[phase])) expect(FLOW_EVENT_TYPES).toContain(type);
  });

  for (const phase of FLOW_PHASES) {
    for (const type of FLOW_EVENT_TYPES) {
      const want = EXPECTED[phase][type];
      it(`${phase} + ${type} -> ${want === undefined ? 'illegal (ignored)' : `${want[0]} [${want[1].join(',')}]`}`, () => {
        const t = transition(at(phase), ev(type));
        if (want === undefined) expect(t).toBeNull();
        else {
          expect(t?.next.phase).toBe(want[0]);
          expect(t?.effects).toEqual(want[1]);
        }
      });
    }
  }

  it('sends room.join from exactly one transition (connecting + open), so no path can join twice', () => {
    const joins: string[] = [];
    for (const phase of FLOW_PHASES) for (const type of FLOW_EVENT_TYPES) if (transition(at(phase), ev(type))?.effects.includes('join') === true) joins.push(`${phase}+${type}`);
    expect(joins).toEqual(['connecting+open']);
  });

  it('remembers where a lost connection returns, and a shutdown wins over a plain loss', () => {
    expect(transition(at('lobby'), ev('lost'))?.next).toEqual(at('reconnecting', 'lobby', 'network'));
    expect(transition(at('joined'), ev('lost'))?.next).toEqual(at('reconnecting', 'joined', 'network'));
    expect(transition(at('joined'), ev('shutdown'))?.next).toEqual(at('reconnecting', 'joined', 'shutdown'));
    expect(transition(at('reconnecting', 'joined', 'shutdown'), ev('lost'))?.next.cause).toBe('shutdown');
    expect(transition(at('reconnecting', 'lobby', 'network'), ev('resumed'))?.next.phase).toBe('lobby');
    expect(transition(at('reconnecting', 'joined', 'network'), ev('resumed'))?.next.phase).toBe('joined');
  });

  it('maps every phase to the connection the stores and the banner read', () => {
    expect(FLOW_PHASES.map(connectionOf)).toEqual(['idle', 'connecting', 'connecting', 'lobby', 'joined', 'resuming', 'denied', 'ended', 'idle']);
  });
});

describe('roomFlow: pure helpers', () => {
  const env = { clientUuid: 'u-1234567', client: { device: 'desktop' as const }, media: peerMediaFor({}, { hasAudio: true, hasVideo: true, micOn: true, camOn: false, screenOn: false }), fallbackName: 'Guest' };

  it('builds the join payload: password only when typed, notify only when the link carries it, never a key or a token', () => {
    const plain = buildRoomJoin({ roomId: 'r', name: 'Ada' }, undefined, env);
    expect(plain).not.toHaveProperty('password');
    expect(plain).not.toHaveProperty('notify');
    expect(plain).not.toHaveProperty('avatar');
    expect(buildRoomJoin({ roomId: 'r', name: 'Ada' }, '', env)).not.toHaveProperty('password');
    const full = buildRoomJoin({ roomId: 'r', name: 'Ada', avatar: 'https://x.test/a.png', notify: false, durationSec: 60, token: 'jwt' }, 'pw', env);
    expect(full).toMatchObject({ displayName: 'Ada', password: 'pw', notify: false, durationSec: 60, avatar: 'https://x.test/a.png' });
    expect(JSON.stringify(full)).not.toContain('jwt');
    expect(JSON.stringify(full)).not.toContain('clavis');
    expect(buildRoomJoin({ roomId: 'r' }, undefined, env).displayName).toBe('Guest');
  });

  it('reports the prejoin choice over the live state, and always starts hand, rec and privacy off', () => {
    const facts = { hasAudio: true, hasVideo: true, micOn: true, camOn: true, screenOn: true };
    expect(peerMediaFor({ audio: false, video: false }, facts)).toEqual({ hasAudio: true, hasVideo: true, audio: false, video: false, screen: true, hand: false, rec: false, privacy: false });
    expect(peerMediaFor({}, { ...facts, micOn: false })).toMatchObject({ audio: false, video: true });
  });

  it('translates join answers', () => {
    const typed = (message: unknown): RequestResponse<'room.join'> => ({ kind: 'typed', message } as never);
    expect(outcomeOfResponse(typed(srv('room.joined', joined('r', peerInfo('me'), []))))).toEqual({ kind: 'accepted' });
    expect(outcomeOfResponse(typed({ type: 'lobby.waiting', payload: {} }))).toEqual({ kind: 'accepted' });
    expect(outcomeOfResponse(typed({ type: 'room.denied', payload: { reason: 'locked', detail: 'password_blocked', retryAfterMs: 5000 } }))).toEqual({ kind: 'denied', reason: 'locked', detail: 'password_blocked', retryAfterMs: 5000 });
    expect(outcomeOfResponse({ kind: 'ack', result: undefined })).toEqual({ kind: 'error', code: 'unknown' });
    expect(outcomeOfError({ code: 'room.name_taken' })).toEqual({ kind: 'name_taken' });
    expect(outcomeOfError({ code: 'protocol.invalid_payload', detail: { field: '/payload/avatar' } })).toEqual({ kind: 'avatar_rejected' });
    expect(outcomeOfError({ code: 'client.timeout', message: 'secret text' })).toEqual({ kind: 'error', code: 'client.timeout' });
    expect(outcomeOfError(new Error('boom'))).toEqual({ kind: 'error', code: 'unknown' });
  });

  it('decides what a terminal close means', () => {
    const close = (reason: CloseInfo['reason']): CloseInfo => ({ reason, code: 0 });
    expect(endEventOf(close('user'), 'joined', null)).toEqual({ type: 'leave' });
    expect(endEventOf(close('navigate'), 'joined', null)).toEqual({ type: 'leave' });
    expect(endEventOf(close('room_closed'), 'joined', null)).toEqual({ type: 'ended', reason: 'room_closed' });
    expect(endEventOf(close('superseded'), 'joined', null)).toEqual({ type: 'ended', reason: 'superseded' });
    expect(endEventOf(close('kicked'), 'ended', 'eject_all')).toEqual({ type: 'ended', reason: 'eject_all' });
    expect(endEventOf(close('banned'), 'joined', null)).toEqual({ type: 'ended', reason: 'ban' });
    expect(endEventOf(close('auth_failed'), 'connecting', null)).toEqual({ type: 'denied' });
    expect(endEventOf(close('mint_rejected'), 'connecting', null)).toEqual({ type: 'ended', reason: 'shutdown' });
    expect(releasesMedia('kick') && releasesMedia('ban') && releasesMedia('eject_all') && releasesMedia('duplicate')).toBe(true);
    expect(releasesMedia('room_closed') || releasesMedia('superseded') || releasesMedia('shutdown')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The controller, with a fake client
// ---------------------------------------------------------------------------------------------------------------

class FakeClient implements FlowClient {
  state: SignalingState = 'idle';
  closeInfo: CloseInfo | null = null;
  joins: { payload: RoomJoin; roomId: string; resolve(r: RequestResponse<'room.join'>): void; reject(e: unknown): void }[] = [];
  calls: string[] = [];
  constructor(private readonly bus: EventBus) {}
  connect(): void {
    this.calls.push('connect');
    if (this.state === 'idle' || this.state === 'closed') this.state = 'connecting';
  }
  restart(): void {
    this.calls.push('restart');
    this.state = 'connecting';
  }
  leave(): Promise<void> {
    this.calls.push('leave');
    return Promise.resolve();
  }
  request(_type: 'room.join', payload: RoomJoin, options: { roomId: string }): Promise<RequestResponse<'room.join'>> {
    this.calls.push('room.join');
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
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe('RoomFlow', () => {
  let bus: EventBus;
  let client: FakeClient;
  let order: string[];
  let flow: RoomFlow;
  let ports: FlowPorts;
  const request = { roomId: 'demo', name: 'Ada' };

  beforeEach(() => {
    roomStore.getState().resetRoom();
    moderationStore.getState().reset();
    order = [];
    bus = createEventBus();
    client = new FakeClient(bus);
    ports = {
      bus,
      client,
      prepare: () => { order.push('prepare'); },
      buildJoin: (r, password) => ({ displayName: r.name ?? '', clientUuid: 'u-1234567', media: peerMediaFor({}, { hasAudio: false, hasVideo: false, micOn: false, camOn: false, screenOn: false }), client: {}, ...(password === undefined ? {} : { password }) }),
      beforeLeave: () => { order.push('beforeLeave'); return Promise.resolve(); },
      onEnded: (reason) => { order.push(`ended:${reason}`); },
      teardown: () => { order.push('teardown'); },
    };
    flow = new RoomFlow(ports);
  });
  afterEach(() => {
    flow.dispose();
  });

  const answer = (message: unknown): RequestResponse<'room.join'> => ({ kind: 'typed', message } as never);
  const joinedFrame = (): ReturnType<typeof srv<'room.joined'>> => srv('room.joined', joined('demo', peerInfo('me'), []));
  const reachJoined = async (): Promise<void> => {
    const outcome = flow.join(request, undefined);
    client.open();
    await flush();
    expect(client.joins).toHaveLength(1);
    bus.emit('room.joined', joinedFrame());
    client.joins[0]?.resolve(answer(joinedFrame()));
    await expect(outcome).resolves.toEqual({ kind: 'accepted' });
  };

  it('connects with the relay codec installed first, joins once the client is open, and the stores follow', async () => {
    const outcome = flow.join(request, 'pw');
    expect(order).toEqual(['prepare']);
    expect(client.calls).toEqual(['connect']);
    expect(roomStore.getState().connection).toBe('connecting');
    expect(client.joins).toHaveLength(0); // not before the welcome
    client.open();
    await flush();
    expect(flow.phase).toBe('joining');
    expect(client.joins[0]?.payload).toMatchObject({ displayName: 'Ada', password: 'pw' });
    bus.emit('room.joined', joinedFrame());
    client.joins[0]?.resolve(answer(joinedFrame()));
    await expect(outcome).resolves.toEqual({ kind: 'accepted' });
    expect(flow.phase).toBe('joined');
  });

  it('never sends a second room.join: double submit, adopt by the page, a second open', async () => {
    const first = flow.join(request, undefined);
    const second = flow.join(request, undefined);
    expect(second).toBe(first);
    client.open();
    await flush();
    client.open(); // a duplicated open is ignored in `joining`
    flow.adopt(request);
    flow.adopt(request);
    expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(1);
    expect(flow.ignored).toBe(0); // a second `open` while joining is a legal no-op
    bus.emit('room.joined', joinedFrame());
    client.joins[0]?.resolve(answer(joinedFrame()));
    await first;
    flow.adopt(request); // the room page after the prejoin: nothing to do
    expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(1);
  });

  it('adopt() on a fresh flow joins (a room entered without the prejoin) and keeps the page from joining another room', async () => {
    flow.adopt(request);
    client.open();
    await flush();
    expect(client.joins).toHaveLength(1);
    await expect(flow.join({ roomId: 'other' }, undefined)).resolves.toEqual({ kind: 'error', code: 'room.mismatch' });
    expect(client.joins).toHaveLength(1);
  });

  it('lobby: waiting, then admitted by a push without ackOf, or rejected', async () => {
    const outcome = flow.join(request, undefined);
    client.open();
    await flush();
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 1 }));
    client.joins[0]?.resolve(answer({ type: 'lobby.waiting', payload: {} }));
    await expect(outcome).resolves.toEqual({ kind: 'accepted' });
    expect(flow.phase).toBe('lobby');
    bus.emit('room.joined', joinedFrame());
    expect(flow.phase).toBe('joined');
  });

  it('lobby rejected -> denied with the reason in the stores', async () => {
    void flow.join(request, undefined);
    client.open();
    await flush();
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 1 }));
    bus.emit('lobby.rejected', srv('lobby.rejected', { reason: 'rejected' }));
    expect(flow.phase).toBe('denied');
  });

  it('denied: the prejoin gets the fields, and a retry with a password reuses the open connection (one join per attempt)', async () => {
    const first = flow.join(request, undefined);
    client.open();
    await flush();
    bus.emit('room.denied', srv('room.denied', { reason: 'locked', detail: 'password_required' }));
    client.joins[0]?.resolve(answer({ type: 'room.denied', payload: { reason: 'locked', detail: 'password_required' } }));
    await expect(first).resolves.toEqual({ kind: 'denied', reason: 'locked', detail: 'password_required' });
    expect(flow.phase).toBe('denied');
    const retry = flow.join(request, 'secret');
    await flush(); // the open connection is noticed on a microtask, then the join goes out on the next
    expect(client.joins).toHaveLength(2);
    expect(client.joins[1]?.payload.password).toBe('secret');
    bus.emit('room.joined', joinedFrame());
    client.joins[1]?.resolve(answer(joinedFrame()));
    await expect(retry).resolves.toEqual({ kind: 'accepted' });
  });

  it('a failed request goes back to idle with the code, and the next attempt does not need a second connect', async () => {
    const outcome = flow.join(request, undefined);
    client.open();
    await flush();
    client.joins[0]?.reject({ code: 'room.name_taken' });
    await expect(outcome).resolves.toEqual({ kind: 'name_taken' });
    expect(flow.phase).toBe('idle');
  });

  it('connection loss while joined: reconnecting, then resumed returns to joined; the join is not repeated', async () => {
    await reachJoined();
    client.setState('reconnecting');
    expect(flow.phase).toBe('reconnecting');
    client.setState('open');
    bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: true })));
    expect(flow.phase).toBe('joined');
    expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(1);
  });

  it('shutdown: the announced restart is followed, a fresh session re-keys through room.joined', async () => {
    await reachJoined();
    bus.emit('session.shutdown', srv('session.shutdown', { reason: 'restart', message: 'x', reconnectAfterMs: 2000 }));
    expect(flow.snapshot).toEqual(at('reconnecting', 'joined', 'shutdown'));
    client.setState('reconnecting'); // 4010: still the shutdown cause
    expect(flow.snapshot.cause).toBe('shutdown');
    client.setState('open');
    bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: false })));
    expect(flow.phase).toBe('reconnecting'); // the client replays room.join itself; the answer is what ends the wait
    bus.emit('room.joined', joinedFrame());
    expect(flow.phase).toBe('joined');
  });

  it('kicked / room closed / superseded end the flow with the right reason and release the engines through onEnded', async () => {
    await reachJoined();
    bus.emit('session.kicked', srv('session.kicked', { kind: 'kick', banned: false }));
    expect(order).toContain('ended:kick');
    expect(flow.phase).toBe('ended');
    expect(roomStore.getState().endedReason).toBe('kick');
    client.closeInfo = { reason: 'kicked', code: 4004 };
    client.setState('closed'); // the close that follows the frame is the same fact
    expect(flow.ignored).toBe(0);
    expect(order.filter((o) => o.startsWith('ended:'))).toHaveLength(1);
  });

  it('4006 and 4007 closes set the real reason (the bindings say "shutdown" for any close)', async () => {
    await reachJoined();
    roomStore.getState().setEnded('shutdown');
    client.closeInfo = { reason: 'superseded', code: 4007 };
    client.setState('closed');
    expect(roomStore.getState().endedReason).toBe('superseded');
    expect(flow.phase).toBe('ended');
  });

  it('"use here" after an end: a fresh session, then the join again with the same parameters and the same password', async () => {
    const first = flow.join(request, 'pw');
    client.open();
    await flush();
    bus.emit('room.joined', joinedFrame());
    client.joins[0]?.resolve(answer(joinedFrame()));
    await first;
    client.closeInfo = { reason: 'superseded', code: 4007 };
    client.setState('closed');
    flow.restart();
    expect(client.calls).toContain('restart');
    client.open();
    await flush();
    expect(client.joins).toHaveLength(2);
    expect(client.joins[1]?.payload).toMatchObject({ displayName: 'Ada', password: 'pw' });
    expect(client.joins[1]?.roomId).toBe('demo');
  });

  describe('"use here" refused', () => {
    const endAndRestart = async (): Promise<ReturnType<typeof vi.fn>> => {
      const onRestartRefused = vi.fn();
      flow.dispose();
      flow = new RoomFlow({ ...ports, onRestartRefused });
      const first = flow.join(request, 'pw');
      client.open();
      await flush();
      bus.emit('room.joined', joinedFrame());
      client.joins[0]?.resolve(answer(joinedFrame()));
      await first;
      client.closeInfo = { reason: 'superseded', code: 4007 };
      client.setState('closed');
      flow.restart();
      client.open();
      await flush();
      expect(client.joins).toHaveLength(2);
      return onRestartRefused;
    };

    it('room.name_taken: the owner is told once, with the outcome, instead of the tab waiting on "Connecting..."', async () => {
      const onRestartRefused = await endAndRestart();
      client.joins[1]?.reject({ code: 'room.name_taken' });
      await flush();
      expect(onRestartRefused).toHaveBeenCalledTimes(1);
      expect(onRestartRefused).toHaveBeenCalledWith({ kind: 'name_taken' });
      expect(flow.phase).toBe('idle');
    });

    it('another failure of the join is reported with its code', async () => {
      const onRestartRefused = await endAndRestart();
      client.joins[1]?.reject({ code: 'client.timeout' });
      await flush();
      expect(onRestartRefused).toHaveBeenCalledWith({ kind: 'error', code: 'client.timeout' });
    });

    it('a refused avatar is an error of the restart (no prejoin to drop it), not a tab left on "Connecting..."', async () => {
      const onRestartRefused = await endAndRestart();
      client.joins[1]?.reject({ code: 'protocol.invalid_payload', detail: { field: '/payload/avatar' } });
      await flush();
      expect(onRestartRefused).toHaveBeenCalledTimes(1);
      expect(onRestartRefused).toHaveBeenCalledWith({ kind: 'error', code: 'protocol.invalid_payload' });
      expect(flow.phase).toBe('idle');
    });

    it('an accepted join is not a refusal', async () => {
      const onRestartRefused = await endAndRestart();
      bus.emit('room.joined', joinedFrame());
      client.joins[1]?.resolve(answer(joinedFrame()));
      await flush();
      expect(onRestartRefused).not.toHaveBeenCalled();
    });

    it('a wait that is replaced or left (client.disconnected) is not a refusal', async () => {
      const onRestartRefused = await endAndRestart();
      void flow.join(request, undefined); // a prejoin submit replaces the wait of the restart
      client.joins[1]?.reject({ code: 'client.disconnected' });
      await flush();
      expect(onRestartRefused).not.toHaveBeenCalled();
    });
  });

  it('auth failure while connecting is a denial that sends the user to the login, not an end', async () => {
    const outcome = flow.join(request, undefined);
    flow.onNotice({ kind: 'auth_required' });
    client.closeInfo = { reason: 'auth_failed', code: 0 };
    client.setState('closed');
    await expect(outcome).resolves.toEqual({ kind: 'denied', reason: 'unauthorized', loginUrl: '/login' });
    expect(roomStore.getState().deniedReason).toBe('unauthorized');
    expect(moderationStore.getState().end?.loginUrl).toBe('/login');
  });

  it('a stale bundle (4003) tells the user and does NOT reload by itself; the reload is what "Join again" does', () => {
    const onReloadNeeded = vi.fn();
    const reload = vi.fn();
    flow.dispose();
    flow = new RoomFlow({ ...ports, onReloadNeeded, reload });
    const outcome = flow.join(request, undefined);
    void outcome;
    flow.onNotice({ kind: 'reload_required' });
    client.closeInfo = { reason: 'unsupported_version', code: 4003 };
    client.setState('closed');
    expect(onReloadNeeded).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled(); // a mixed-version rollout must not loop
    flow.restart();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(client.calls).not.toContain('restart');
  });

  it('leave: the recording is finalised BEFORE room.leave, then everything is released; idempotent', async () => {
    await reachJoined();
    const a = flow.leave();
    const b = flow.leave();
    expect(b).toBe(a);
    await a;
    expect(order.slice(-2)).toEqual(['beforeLeave', 'teardown']);
    expect(order.indexOf('beforeLeave')).toBeLessThan(order.indexOf('teardown'));
    expect(client.calls.indexOf('leave')).toBeGreaterThan(-1);
    expect(flow.phase).toBe('left');
    expect(bus.listenerCount()).toBe(0); // the flow's own listeners are gone
    await flow.leave();
    expect(order.filter((o) => o === 'teardown')).toHaveLength(1);
  });

  it('ignores the state changes of ANOTHER client on the shared bus (the visit that is still leaving)', async () => {
    const outcome = flow.join(request, undefined);
    await flush();
    expect(flow.phase).toBe('connecting');
    bus.emit('signaling.state', { state: 'open' }); // not our client: it is still `connecting`
    bus.emit('signaling.state', { state: 'closed' });
    await flush();
    expect(flow.phase).toBe('connecting');
    expect(client.joins).toHaveLength(0);
    expect(flow.ignored).toBe(0);
    void outcome;
  });

  describe('a join in flight when the connection drops (W13 note: the answer after the resume)', () => {
    const dropWithJoinInFlight = async (): Promise<{ outcome: Promise<unknown> }> => {
      const outcome = flow.join(request, 'pw');
      client.open();
      await flush();
      client.setState('reconnecting');
      client.joins[0]?.reject({ code: 'client.disconnected' }); // the client refuses what was on the wire, then keeps its pending join
      await flush();
      return { outcome };
    };

    it('is not an outcome: the flow stays in joining, a second click joins the same wait, and no second room.join is sent', async () => {
      const { outcome } = await dropWithJoinInFlight();
      expect(flow.phase).toBe('joining');
      expect(flow.join(request, 'pw')).toBe(outcome);
      client.setState('open');
      bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: true })));
      bus.emit('room.joined', joinedFrame()); // the push of the resume, answering the pending join
      await expect(outcome).resolves.toEqual({ kind: 'accepted' });
      expect(flow.phase).toBe('joined');
      expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(1);
      expect(flow.ignored).toBe(0);
    });

    it('the answer can be a lobby wait or a denial with its fields', async () => {
      const { outcome: waiting } = await dropWithJoinInFlight();
      bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 1 }));
      await expect(waiting).resolves.toEqual({ kind: 'accepted' });
      expect(flow.phase).toBe('lobby');
    });

    it('a denial after the resume reaches the prejoin with its fields', async () => {
      const { outcome } = await dropWithJoinInFlight();
      bus.emit('room.denied', srv('room.denied', { reason: 'locked', detail: 'password_invalid' }));
      await expect(outcome).resolves.toEqual({ kind: 'denied', reason: 'locked', detail: 'password_invalid' });
      expect(flow.phase).toBe('denied');
    });

    it('a fresh session replays nothing: the join is lost, the prejoin hears it, and the next click sends exactly one more join', async () => {
      const { outcome } = await dropWithJoinInFlight();
      client.setState('open');
      bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: false })));
      await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.disconnected' });
      expect(flow.phase).toBe('idle');
      void flow.join(request, 'pw');
      await flush();
      expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(2);
    });

    it('after a resume the server may never have seen the join: the wait ends after the answer timeout', async () => {
      vi.useFakeTimers();
      try {
        const { outcome } = await dropWithJoinInFlight();
        client.setState('open');
        bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: true })));
        await vi.advanceTimersByTimeAsync(JOIN_ANSWER_WAIT_MS - 1);
        expect(flow.phase).toBe('joining');
        await vi.advanceTimersByTimeAsync(1);
        await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.timeout' });
        expect(flow.phase).toBe('idle');
        // the join is declared failed: the client is told to forget it (its gate then refuses a late answer with room.leave)
        expect(client.calls).toContain('leave');
        bus.emit('room.joined', joinedFrame()); // a very late frame that got through anyway: the flow does not follow it
        expect(flow.phase).toBe('idle');
        expect(flow.ignored).toBe(1);
        void flow.join(request, 'pw'); // the next click joins afresh, once
        await flush();
        expect(client.calls.filter((c) => c === 'room.join')).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('leave waits for room.leave to be written (a sealed codec writes late) but never longer than the flush cap', async () => {
    vi.useFakeTimers();
    try {
      await reachJoined();
      let release!: () => void;
      client.leave = () => {
        client.calls.push('leave');
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      const exit = flow.leave();
      await vi.advanceTimersByTimeAsync(LEAVE_FLUSH_MS - 1);
      expect(order).not.toContain('teardown'); // the frame has not been confirmed written yet: the socket is not closed
      release();
      await exit;
      expect(order).toContain('teardown');
      // and a server that never answers does not hold the exit
      const second = new RoomFlow(ports);
      void second.join(request, undefined);
      client.open();
      await flush();
      client.leave = () => new Promise<void>(() => undefined);
      order.length = 0;
      const stuck = second.leave();
      await vi.advanceTimersByTimeAsync(LEAVE_FLUSH_MS);
      await stuck;
      expect(order).toContain('teardown');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leave while the join is in flight settles the prejoin and leaves cleanly', async () => {
    const outcome = flow.join(request, undefined);
    client.open();
    await flush();
    await flow.leave();
    await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.disconnected' });
    expect(order).toContain('teardown');
    client.joins[0]?.resolve(answer(joinedFrame())); // a late answer changes nothing
    expect(flow.phase).toBe('left');
  });

  it('an abort of the prejoin after the answer left the room again (nobody adopts it)', async () => {
    const controller = new AbortController();
    const outcome = flow.join(request, undefined, controller.signal);
    client.open();
    await flush();
    controller.abort();
    await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.disconnected' });
    await vi.waitFor(() => {
      expect(order).toContain('teardown');
    });
  });
});

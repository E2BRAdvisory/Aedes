import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { breakoutStore } from './breakoutStore';
import { moderationStore } from './moderationStore';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const state = { active: true, isManager: false, now: 1_000, isMain: false, room: { index: 0, name: 'Room 1' }, endsAt: 9_000, allowReturn: true, helpRequested: false };

let bus: EventBus;
let unbind: () => void;
beforeEach(() => {
  roomStore.getState().resetRoom();
  moderationStore.getState().reset();
  breakoutStore.getState().reset();
  bus = createEventBus();
  unbind = bindStores(bus, { now: () => 400 });
});
afterEach(() => {
  unbind();
});

describe('bindings: breakout session (P5-T11)', () => {
  it('breakout.state sets the view with the clock offset (server now - local now); an inactive state also clears the warning', () => {
    breakoutStore.getState().setWarning({ endsAt: 9_000, remainingMs: 60_000 });
    bus.emit('breakout.state', srv('breakout.state', { state }));
    expect(roomStore.getState().breakout).toMatchObject({ state, clockOffset: 600, myRoom: { index: 0, name: 'Room 1' } });
    expect(breakoutStore.getState().warning).not.toBeNull();
    bus.emit('breakout.state', srv('breakout.state', { state: { ...state, active: false }, reason: 'closed' }));
    expect(roomStore.getState().breakout.state?.active).toBe(false);
    expect(breakoutStore.getState().warning).toBeNull();
  });

  it('keeps messages, help requests and the warning in the store, as data', () => {
    bus.emit('breakout.message', srv('breakout.message', { message: 'hello', fromName: 'Ada', fromPeerId: PEER }));
    bus.emit('breakout.help', srv('breakout.help', { roomIndex: 1, roomName: 'Room 2', peerName: 'Bo' }));
    bus.emit('breakout.warning', srv('breakout.warning', { endsAt: 9_000, remainingMs: 60_000 }));
    const s = breakoutStore.getState();
    expect(s.messages).toMatchObject([{ message: 'hello', fromName: 'Ada', fromPeerId: PEER, at: 400 }]);
    expect(s.help).toMatchObject([{ roomIndex: 1, roomName: 'Room 2', peerName: 'Bo' }]);
    expect(s.warning).toEqual({ endsAt: 9_000, remainingMs: 60_000 });
  });

  it('a room change (the move) and the exit clear what belongs to the old room', () => {
    bus.emit('room.joined', srv('room.joined', joined('room-1', peerInfo('me'), [])));
    bus.emit('breakout.message', srv('breakout.message', { message: 'hello', fromName: 'Ada', fromPeerId: PEER }));
    breakoutStore.getState().setMigration({ status: 'moving', roomName: 'Room 1', isMain: false, reason: 'host' });
    bus.emit('room.joined', srv('room.joined', joined('room-1~b1-0123456789ab', peerInfo('me'), [], { mainRoomId: 'room-1' })));
    expect(breakoutStore.getState()).toMatchObject({ messages: [], migration: { status: 'idle' } });
    bus.emit('breakout.help', srv('breakout.help', { roomIndex: 1, roomName: 'Room 2', peerName: 'Bo' }));
    bus.emit('room.exit', { reason: 'user' });
    expect(breakoutStore.getState().help).toEqual([]);
  });

  it('a join that answers a move is not a denial of the visit: no end screen for "full" or a stale ticket; a denial of a plain join still is', () => {
    bus.emit('room.joined', srv('room.joined', joined('room-1', peerInfo('me'), [])));
    bus.emit('room.denied', srv('room.denied', { reason: 'full' }));
    expect(roomStore.getState()).toMatchObject({ connection: 'joined', deniedReason: null });
    expect(moderationStore.getState().end).toBeNull();
    roomStore.getState().setConnection('connecting');
    bus.emit('room.denied', srv('room.denied', { reason: 'unauthorized', detail: 'breakout_ticket' }));
    expect(roomStore.getState().connection).toBe('connecting'); // the flow joins the main room without the ticket
    expect(moderationStore.getState().end).toBeNull();
    bus.emit('room.denied', srv('room.denied', { reason: 'locked', detail: 'password_required' }));
    expect(roomStore.getState()).toMatchObject({ connection: 'denied', deniedReason: 'locked' });
    expect(moderationStore.getState().end).toEqual({ detail: 'password_required' });
  });

  it('listeners are released with the binding', () => {
    unbind();
    expect(bus.listenerCount('breakout.message')).toBe(0);
    expect(bus.listenerCount('breakout.help')).toBe(0);
    expect(bus.listenerCount('breakout.warning')).toBe(0);
    unbind = bindStores(bus);
  });
});

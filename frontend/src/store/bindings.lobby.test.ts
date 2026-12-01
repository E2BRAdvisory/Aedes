import { beforeEach, describe, expect, it } from 'vitest';

import { EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

let bus: EventBus;
let unbind: () => void = () => undefined;
beforeEach(() => {
  roomStore.getState().resetRoom();
  bus = new EventBus();
  unbind();
  unbind = bindStores(bus);
});

describe('the lobby wait of the local user (P5-T12)', () => {
  it('lobby.waiting records the place in line and when the wait started, and puts the connection in the lobby', () => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 2, since: 1234 }));
    expect(roomStore.getState().lobbyWait).toEqual({ position: 2, since: 1234 });
    expect(roomStore.getState().connection).toBe('lobby');
  });

  it('a later lobby.waiting (after a resume) replaces it', () => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 3, since: 10 }));
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    expect(roomStore.getState().lobbyWait).toEqual({ position: 1, since: 10 });
  });

  it('being let in (room.joined without ackOf) clears the wait and opens the room', () => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo('me'), [])));
    expect(roomStore.getState().lobbyWait).toBeNull();
    expect(roomStore.getState().connection).toBe('joined');
  });

  it.each([['rejected'], ['timeout'], ['room_closed']] as const)('lobby.rejected (%s) clears the wait and shows the end screen with that reason', (reason) => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    bus.emit('lobby.rejected', srv('lobby.rejected', { reason }));
    expect(roomStore.getState().lobbyWait).toBeNull();
    expect(roomStore.getState().connection).toBe('denied');
    expect(roomStore.getState().deniedReason).toBe(reason);
  });

  it('room.denied (the re-run of the join refused the admission) and a kick clear it too', () => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    bus.emit('room.denied', srv('room.denied', { reason: 'banned' }));
    expect(roomStore.getState().lobbyWait).toBeNull();
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    bus.emit('session.kicked', srv('session.kicked', { kind: 'eject_all', banned: false }));
    expect(roomStore.getState().lobbyWait).toBeNull();
  });

  it('leaving the room forgets it', () => {
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 10 }));
    bus.emit('room.exit', { roomId: 'r', reason: 'left' } as never);
    expect(roomStore.getState().lobbyWait).toBeNull();
  });

  it('a presenter demoted to guest loses the list of waiters (the server stops sending it)', () => {
    roomStore.setState({ selfPeerId: 'me', role: 'presenter' });
    bus.emit('lobby.list', srv('lobby.list', { entries: [{ peerId: 'a', displayName: 'A', waitingSince: 1, authenticated: false }] }));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: 'me', changes: { role: 'guest' } }));
    expect(roomStore.getState().lobbyWaiting).toEqual([]);
    // a promotion between presenter levels, or a change of somebody else, keeps it
    bus.emit('lobby.list', srv('lobby.list', { entries: [{ peerId: 'a', displayName: 'A', waitingSince: 1, authenticated: false }] }));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: 'other', changes: { role: 'guest' } }));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: 'me', changes: { role: 'host' } }));
    expect(roomStore.getState().lobbyWaiting).toHaveLength(1);
  });

  it('lobby.list (presenters) fills the list of waiters and room.updated flips the switch', () => {
    bus.emit('lobby.list', srv('lobby.list', { entries: [{ peerId: 'a', displayName: 'A', waitingSince: 1, authenticated: false }] }));
    expect(roomStore.getState().lobbyWaiting.map((e) => e.peerId)).toEqual(['a']);
    bus.emit('room.updated', srv('room.updated', { lobbyEnabled: true }));
    expect(roomStore.getState().lobbyEnabled).toBe(true);
  });
});

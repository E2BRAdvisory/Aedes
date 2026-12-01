// P5-T09: how the shared player is mirrored in the collab store (room state vs. what was shared with this peer alone).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { collabStore } from './collabStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

const URL_A = 'https://cdn.example.org/a.mp4';
const URL_B = 'https://cdn.example.org/b.mp3';

let bus: EventBus;
let unbind: () => void;

const join = (roomId: string, over = {}): void => {
  bus.emit('room.joined', srv('room.joined', joined(roomId, peerInfo('me'), [peerInfo('p1')], over)));
};
const player = () => collabStore.getState().player;

beforeEach(() => {
  roomStore.getState().resetRoom();
  peersStore.getState().reset();
  collabStore.getState().reset();
  bus = createEventBus();
  unbind = bindStores(bus);
});
afterEach(() => {
  unbind();
});

describe('player state', () => {
  it('a late joiner (and a resumed session) opens the player from room.joined.player, as room state', () => {
    join('r1', { player: { url: URL_A, openedBy: 'p1', openedAt: 1 } });
    expect(player()).toMatchObject({ open: true, url: URL_A, kind: 'video', openedBy: 'p1', scope: 'room' });
  });

  it('a snapshot without a player closes a stale one (room change or resume after it was closed)', () => {
    collabStore.getState().setPlayer(URL_A, 'p1', 'room');
    join('r2');
    expect(player()).toMatchObject({ open: false, url: null });
  });

  it('a room-wide player.open is room state; one with a target is private to this peer', () => {
    join('r1');
    bus.emit('player.open', srv('player.open', { url: URL_A }, { senderId: 'p1' }));
    expect(player()).toMatchObject({ open: true, url: URL_A, openedBy: 'p1', scope: 'room' });
    bus.emit('player.open', srv('player.open', { url: URL_B }, { senderId: 'p1', targetPeerId: 'me' }));
    expect(player()).toMatchObject({ open: true, url: URL_B, kind: 'audio', scope: 'private' });
  });

  it('a room-wide player.close clears the player, whatever its scope', () => {
    join('r1');
    bus.emit('player.open', srv('player.open', { url: URL_A }, { senderId: 'p1' }));
    bus.emit('player.close', srv('player.close', {}, { senderId: 'p1' }));
    expect(player().open).toBe(false);
    bus.emit('player.open', srv('player.open', { url: URL_A }, { senderId: 'p1', targetPeerId: 'me' }));
    bus.emit('player.close', srv('player.close', {}, { senderId: 'p2' }));
    expect(player().open).toBe(false);
  });

  it('a close addressed to this peer ends only what was shared with it alone: the room player stays', () => {
    join('r1');
    bus.emit('player.open', srv('player.open', { url: URL_A }, { senderId: 'p1' }));
    bus.emit('player.close', srv('player.close', {}, { senderId: 'p1', targetPeerId: 'me' }));
    expect(player()).toMatchObject({ open: true, scope: 'room' });
    bus.emit('player.open', srv('player.open', { url: URL_B }, { senderId: 'p1', targetPeerId: 'me' }));
    bus.emit('player.close', srv('player.close', {}, { senderId: 'p1', targetPeerId: 'me' }));
    expect(player().open).toBe(false);
  });

  it('leaving for another room drops a private player with the rest of the room state', () => {
    join('r1');
    bus.emit('player.open', srv('player.open', { url: URL_B }, { senderId: 'p1', targetPeerId: 'me' }));
    join('r2');
    expect(player().open).toBe(false);
  });
});

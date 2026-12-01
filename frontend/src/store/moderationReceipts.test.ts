import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores, type ModerationReceiver } from './bindings';
import { moderationStore } from './moderationStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

let bus: EventBus;
let unbind: () => void;
let media: { [K in keyof ModerationReceiver]: Mock<ModerationReceiver[K]> };

beforeEach(() => {
  moderationStore.setState({ notices: [], end: null });
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  media = { muteMic: vi.fn(), stopCamera: vi.fn(), stopScreen: vi.fn(), setNoiseSuppression: vi.fn() };
  bus = createEventBus();
  unbind = bindStores(bus, { moderation: () => media });
  const named = (id: string, role: 'host' | 'presenter' | 'guest') => peerInfo(id, { displayName: `N-${id}`, role });
  act(() => {
    roomStore.setState({ connection: 'joined', role: 'guest', selfPeerId: 'me', roomId: 'room-1' });
    peersStore.getState().setPeers(peerInfo('me', { role: 'guest' }), [named('mod', 'presenter'), named('host', 'host'), named('g2', 'guest')]);
  });
});
afterEach(() => {
  unbind();
});

describe('client obligations on a received moderation.*', () => {
  it.each([
    ['moderation.mute', 'muteMic'],
    ['moderation.hide', 'stopCamera'],
    ['moderation.stop_screen', 'stopScreen'],
  ] as const)('%s from a presenter calls the media service (%s)', (type, method) => {
    bus.emit(type, srv(type, {}, { senderId: 'mod' }));
    expect(media[method]).toHaveBeenCalledTimes(1);
    expect(moderationStore.getState().notices).toHaveLength(1);
  });

  it('obeys the host and forwards the noise suppression value', () => {
    bus.emit('moderation.noise_suppression', srv('moderation.noise_suppression', { enabled: true }, { senderId: 'host' }));
    expect(media.setNoiseSuppression).toHaveBeenCalledWith(true);
  });

  it.each([
    ['a guest', 'g2'],
    ['an unknown sender', 'ghost'],
    ['the local user', 'me'],
    ['no sender', undefined],
  ])('ignores a moderation.mute from %s', (_label, senderId) => {
    bus.emit('moderation.mute', srv('moderation.mute', {}, senderId === undefined ? {} : { senderId }));
    expect(media.muteMic).not.toHaveBeenCalled();
    expect(moderationStore.getState().notices).toEqual([]);
  });

  it('does nothing to the media of a sender whose role was demoted before the frame arrived', () => {
    act(() => {
      bus.emit('room.joined', srv('room.joined', joined('room-1', peerInfo('me'), [peerInfo('mod', { role: 'guest' })])));
    });
    bus.emit('moderation.hide', srv('moderation.hide', {}, { senderId: 'mod' }));
    expect(media.stopCamera).not.toHaveBeenCalled();
  });

  it('records the notice even when no media service is registered yet', () => {
    unbind();
    bus = createEventBus();
    unbind = bindStores(bus, {});
    bus.emit('moderation.mute', srv('moderation.mute', {}, { senderId: 'mod' }));
    expect(moderationStore.getState().notices).toHaveLength(1);
  });

  it('drops pending receipts when the room id changes', () => {
    bus.emit('moderation.mute', srv('moderation.mute', {}, { senderId: 'mod' }));
    expect(moderationStore.getState().notices).toHaveLength(1);
    act(() => {
      roomStore.setState({ roomId: 'room-2' });
    });
    expect(moderationStore.getState().notices).toEqual([]);
  });

  it('ignores a frame whose sender is the local user even when it is in peers with the host role', () => {
    act(() => {
      peersStore.getState().upsertPeer(peerInfo('me', { role: 'host' }));
    });
    expect(peersStore.getState().peers.get('me')?.role).toBe('host');
    bus.emit('moderation.mute', srv('moderation.mute', {}, { senderId: 'me' }));
    expect(media.muteMic).not.toHaveBeenCalled();
    expect(moderationStore.getState().notices).toEqual([]);
  });

  it('forgets pending receipts when the room is left', () => {
    bus.emit('moderation.mute', srv('moderation.mute', {}, { senderId: 'mod' }));
    bus.emit('room.exit', { reason: 'user' });
    expect(moderationStore.getState().notices).toEqual([]);
  });
});

describe('end-state details', () => {
  it('keeps the detail of room.denied and session.kicked for the end screens, and clears it on a new join', () => {
    act(() => {
      roomStore.getState().setConnection('connecting'); // a denial answers a join; one that arrives in a room answers a move (P5-T11)
    });
    bus.emit('room.denied', srv('room.denied', { reason: 'unauthorized', loginUrl: '/login', detail: 'login_required' }));
    expect(moderationStore.getState().end).toEqual({ detail: 'login_required', loginUrl: '/login' });
    bus.emit('session.kicked', srv('session.kicked', { kind: 'kick', byName: 'Ann', reason: 'spam', banned: false }));
    expect(moderationStore.getState().end).toEqual({ byName: 'Ann', reason: 'spam', banned: false });
    act(() => {
      bus.emit('room.joined', srv('room.joined', joined('room-2', peerInfo('me'), [])));
    });
    expect(moderationStore.getState().end).toBeNull();
  });
});


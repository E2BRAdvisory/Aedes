/**
 * Contract between the signaling decoder and the real store bindings: a frame that the decoder lets through, even one of
 * the types that are validated only as "a plain object", must never make a binding listener throw.
 */
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../core/events/EventBus';
import { decodeFrame } from '../core/signaling/codec';
import { SHAPE_ONLY_TYPES, validationLevel } from '../core/signaling/payloads';
import { bindStores } from '../store/bindings';

const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const PEER = '0190a5c2-7e00-7000-8000-000000000002';

// strings, so that JSON.parse really creates an own `__proto__` member
const MALFORMED: string[] = [
  '{}',
  '{"version":"x","objectId":7,"url":5,"state":{},"poll":{},"polls":{},"screenOwnerId":[],"disabled":"no"}',
  '{"a":{"b":{"c":[null,1,"x",{}]}},"entries":"nope","peers":null,"room":1}',
  '{"__proto__":{"polluted":true},"constructor":"x","length":-1,"prototype":{"x":1}}',
];

/** Shape-only types that NO binding listens to today. When one starts to, this list must shrink and the type needs full validation. */
const UNLISTENED = [...SHAPE_ONLY_TYPES].sort();

describe('shape-only server frames against the real bindings', () => {
  it('lists the shape-only types and nothing else is of shape level', () => {
    expect(SHAPE_ONLY_TYPES.length).toBeGreaterThanOrEqual(3);
    for (const t of SHAPE_ONLY_TYPES) expect(validationLevel(t)).toBe('shape');
  });

  it('no binding listens to a shape-only type yet (otherwise it needs full validation first)', () => {
    const bus = createEventBus();
    const unbind = bindStores(bus);
    const listened = UNLISTENED.flatMap((t) => (t === 'ack' || bus.listenerCount(t) === 0 ? [] : [t]));
    unbind();
    expect(listened, 'a binding now consumes these shape-only types: validate them fully in payloads.ts and drop them from SHAPE_ONLY_TYPES').toEqual([]);
  });

  it.each(SHAPE_ONLY_TYPES.map((t) => [t]))('%s: no listener throws on malformed members', (type) => {
    const errors: unknown[] = [];
    const bus = createEventBus({ onListenerError: (_t, e) => errors.push(e) });
    const unbind = bindStores(bus);
    let delivered = 0;
    for (const payload of MALFORMED) {
      const raw = `{"id":"${ID}","type":"${type}","roomId":"room-1","senderId":"${PEER}","payload":${payload},"timestamp":1}`;
      const r = decodeFrame(raw);
      if (!r.ok) continue;
      delivered++;
      bus.emit(r.msg.type as never, r.msg as never);
    }
    unbind();
    expect(delivered).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

describe('unsolicited join frames against the real stores', () => {
  it('roomStore.roomId is unchanged by room.joined for rooms the client never asked for', async () => {
    const { vi } = await import('vitest');
    const { SignalingClient } = await import('../core/signaling/SignalingClient');
    const { MockSignalingBus, FakePageEnv, FakeStorage, roomJoinedPayload } = await import('../core/signaling/testing/MockSignalingBus');
    const { roomStore } = await import('../store/roomStore');
    vi.useFakeTimers();
    try {
      const bus = createEventBus();
      const unbind = bindStores(bus);
      const mock = new MockSignalingBus();
      const client = new SignalingClient({
        bus,
        client: { app: 'aedes-web', version: 't' },
        baseUrl: mock.baseUrl,
        ...mock.options(),
        storage: new FakeStorage(),
        pageEnv: new FakePageEnv(),
        createBroadcastChannel: null,
        random: () => 0,
        logger: { debug: () => undefined, warn: () => undefined, error: () => undefined },
      });
      client.connect();
      await vi.advanceTimersByTimeAsync(0);
      const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };
      const joinPayload = { displayName: 'Ada', clientUuid: '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f', media, client: {} };

      // only a pending join on room-1: a push for another room must not put the stores anywhere
      mock.onFrame = (_s, f) => f.type === 'room.join';
      void client.request('room.join', joinPayload, { roomId: 'room-1' }).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      mock.push(mock.socket, 'room.joined', roomJoinedPayload('evil3'), { roomId: 'evil3' });
      expect(roomStore.getState().roomId).toBeNull();

      // confirmed on room-1: unknown ackOf and unsolicited pushes for other rooms change nothing
      const id = mock.socket.framesOf('room.join')[0]?.id ?? '';
      mock.push(mock.socket, 'room.joined', roomJoinedPayload('room-1'), { ackOf: id, roomId: 'room-1' });
      expect(roomStore.getState().roomId).toBe('room-1');
      mock.push(mock.socket, 'room.joined', roomJoinedPayload('evil'), { ackOf: '0190a5c2-7e00-7000-8000-0000000000ee', roomId: 'evil' });
      mock.push(mock.socket, 'room.joined', roomJoinedPayload('evil2'), { roomId: 'evil2' });
      mock.push(mock.socket, 'room.denied', { reason: 'banned' }, { roomId: 'evil2' });
      expect(roomStore.getState().roomId).toBe('room-1');
      expect(roomStore.getState().connection).toBe('joined');

      client.close();
      unbind();
    } finally {
      vi.useRealTimers();
    }
  });
});

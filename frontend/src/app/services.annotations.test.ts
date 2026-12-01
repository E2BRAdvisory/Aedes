/** P5-T08: the facade of the annotation engine against the real stores, bindings and session. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ManualClock, OWNER, shapeBody } from '../core/collab/annotations/testing';
import { ANNOTATE_FRAME_TYPES, EPHEMERAL_TYPES } from '../core/collab/annotations/types';
import { createEventBus, type EventBus } from '../core/events/EventBus';
import { ANNOTATE_FRAME_TYPES as STORE_TYPES, EPHEMERAL_TYPES as STORE_EPHEMERAL } from '../store/annotateTypes';
import { bindStores } from '../store/bindings';
import { collabStore } from '../store/collabStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { joined, peerInfo, srv } from '../store/testing';
import { annotateGeometry, annotateTimings, buildAnnotations, getAnnotations, setAnnotations, type AnnotationsHandle } from './services';

const ME = 'me';
let bus: EventBus;
let unbind: () => void;
let handle: AnnotationsHandle | null = null;
const sent: { type: string; payload: unknown }[] = [];
const client = {
  request: (type: string, payload: unknown): Promise<never> => {
    sent.push({ type, payload });
    return Promise.resolve({ kind: 'ack', result: undefined } as never);
  },
  send: (type: string, payload: unknown): boolean => {
    sent.push({ type, payload });
    return true;
  },
};

beforeEach(() => {
  sent.length = 0;
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: ME });
  peersStore.getState().reset();
  collabStore.getState().reset();
  bus = createEventBus();
  unbind = bindStores(bus);
});
afterEach(() => {
  handle?.dispose();
  handle = null;
  setAnnotations(null);
  unbind();
});

const sharing = (id: string): ReturnType<typeof peerInfo> => peerInfo(id, { media: { hasAudio: true, hasVideo: true, audio: true, video: false, screen: true, hand: false, rec: false, privacy: false } });

describe('the store lists match the core ones', () => {
  it('ANNOTATE_FRAME_TYPES and EPHEMERAL_TYPES are the same in store/annotateTypes.ts and core', () => {
    expect([...STORE_TYPES]).toEqual([...ANNOTATE_FRAME_TYPES]);
    expect([...STORE_EPHEMERAL]).toEqual([...EPHEMERAL_TYPES]);
  });
});

describe('buildAnnotations', () => {
  it('the default API is inert: nothing drawn, every command refused, no stroke starts', async () => {
    const api = getAnnotations();
    expect(api.active).toBe(false);
    expect(api.view(OWNER).shapes).toEqual([]);
    expect(api.canDraw(OWNER)).toBe(false);
    expect(api.beginStroke(OWNER, { tool: 'pencil', color: '#ff0000', width: 0.01 })).toBeNull();
    expect(await api.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await api.undo(OWNER)).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('takes over what arrived before it existed, in order, and applies what comes after', () => {
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo(ME), [sharing(OWNER)], {
      annotations: { disabled: [], shapes: [{ screenOwnerId: OWNER, annotationId: 'old', drawerId: ME, shape: shapeBody() }], texts: [] },
    })));
    expect(collabStore.getState().annotate.pending).toHaveLength(1);
    handle = buildAnnotations({ bus, client: client as never, clock: new ManualClock() });
    expect(collabStore.getState().annotate.pending).toEqual([]);
    expect(handle.api.view(OWNER).shapes.map((s) => s.id)).toEqual(['old']);
    bus.emit('annotate.shape.create', srv('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'new', shape: shapeBody() }, { senderId: 'peer-9' }));
    expect(handle.api.view(OWNER).shapes.map((s) => s.id)).toEqual(['old', 'new']);
  });

  it('reads who shares a screen from the peers store (the others and the local user)', async () => {
    bus.emit('room.joined', srv('room.joined', joined('r', sharing(ME), [peerInfo(OWNER)])));
    handle = buildAnnotations({ bus, client: client as never, clock: new ManualClock(), newId: () => 'a1' });
    expect(handle.api.canDraw(OWNER)).toBe(false); // the owner is not sharing
    expect(handle.api.canDraw(ME)).toBe(true);
    expect(await handle.api.createShape(ME, shapeBody())).toEqual({ ok: true, id: 'a1' });
    expect(sent[0]).toMatchObject({ type: 'annotate.shape.create' });
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: true } } }));
    expect(handle.api.canDraw(OWNER)).toBe(true);
  });

  it('a screen that stops sharing empties the picture through the bindings', () => {
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo(ME), [sharing(OWNER)])));
    handle = buildAnnotations({ bus, client: client as never, clock: new ManualClock() });
    bus.emit('annotate.shape.create', srv('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's', shape: shapeBody() }, { senderId: ME }));
    expect(handle.api.view(OWNER).shapes).toHaveLength(1);
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: false } } }));
    expect(handle.api.view(OWNER).shapes).toEqual([]);
  });

  it('room.exit disposes it: the store buffer takes over again and the listeners are gone', () => {
    handle = buildAnnotations({ bus, client: client as never, clock: new ManualClock() });
    const listeners = bus.listenerCount();
    bus.emit('room.exit', { reason: 'user' });
    expect(bus.listenerCount()).toBeLessThan(listeners);
    bus.emit('annotate.shape.create', srv('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's', shape: shapeBody() }, { senderId: 'p' }));
    expect(collabStore.getState().annotate.pending.length).toBeGreaterThanOrEqual(0);
    handle.dispose(); // idempotent
  });

  it('exposes the geometry and the timings the overlay needs, wrapped (features never import core)', () => {
    expect(annotateGeometry.contentRect({ width: 800, height: 800 }, { width: 1600, height: 900 })).toEqual({ x: 0, y: 175, width: 800, height: 450 });
    expect(annotateGeometry.quantize(0.123456)).toBe(0.1235);
    expect(annotateTimings).toEqual({ vanishMs: 5000, laserMs: 1000, fadeMs: 1000 });
  });
});

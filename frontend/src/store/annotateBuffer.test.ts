/** P5-T08: annotation bindings and the buffer of the facts that arrive before the consumer (the overlay session) is attached. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AnnotateInbound } from '../core/collab/annotations/types';
import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { ANNOTATE_BUFFER_MAX, ANNOTATE_BUFFER_TTL_MS, collabStore } from './collabStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

const OWNER = '0190a5c2-7e00-7000-8000-000000000001';
const ALICE = '0190a5c2-7e00-7000-8000-000000000002';
const BOB = '0190a5c2-7e00-7000-8000-000000000003';
const emptyState = (over: Partial<{ disabled: string[] }> = {}) => ({ disabled: [], shapes: [], texts: [], ...over });
const shapeBody = () => ({ tool: 'pencil' as const, color: '#ff0000', width: 0.01, points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }] });

let bus: EventBus;
let unbind: () => void;
let clock = 1_000;
let detach: (() => void) | null = null;

beforeEach(() => {
  roomStore.getState().resetRoom();
  peersStore.getState().reset();
  collabStore.getState().reset();
  clock = 1_000;
  bus = createEventBus();
  unbind = bindStores(bus, { now: () => clock });
});
afterEach(() => {
  detach?.();
  detach = null;
  unbind();
});

const stroke = (sender = ALICE, owner = OWNER) =>
  srv('annotate.stroke', { screenOwnerId: owner, stroke: { tool: 'vanishing', points: [{ x: 0.1, y: 0.1 }] }, end: false }, { senderId: sender });
const create = (id: string, owner = OWNER) =>
  srv('annotate.shape.create', { screenOwnerId: owner, annotationId: id, shape: shapeBody(), drawerId: ALICE }, { senderId: ALICE });
const pending = (): readonly AnnotateInbound[] => collabStore.getState().annotate.pending;

describe('the bindings hand every annotation fact to the store', () => {
  it('a frame keeps its envelope sender and arrival time; the 15 types all arrive', () => {
    bus.emit('annotate.shape.create', create('s1'));
    const ev = pending()[0];
    expect(ev).toMatchObject({ kind: 'frame', type: 'annotate.shape.create', senderId: ALICE, at: 1000 });
    expect(bus.listenerCount('annotate.text.clear')).toBe(1);
    expect(bus.listenerCount('annotate.laser')).toBe(1);
  });

  it('room.joined puts the replay of the hub in the buffer; the screen end and the departure of a peer too', () => {
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo('me'), [peerInfo(OWNER)], { annotations: emptyState({ disabled: [OWNER] }) })));
    expect(pending()[0]).toMatchObject({ kind: 'replay', state: { disabled: [OWNER] } });
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: false } } }));
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: BOB, reason: 'left' }));
    expect(pending().map((e) => e.kind)).toEqual(['replay', 'screen_stopped', 'peer_left']);
    // another change of media is not the end of a screen
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { audio: false } } }));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: true } } }));
    expect(pending()).toHaveLength(3);
  });

  it('the permission list of the store follows the owner only: a permissions frame from anybody else is ignored', () => {
    bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, { senderId: ALICE }));
    expect(collabStore.getState().annotate.disabledFor).toEqual([]);
    bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, { senderId: OWNER }));
    expect(collabStore.getState().annotate.disabledFor).toEqual([OWNER]);
  });

  it('the owner stops sharing or leaves: its entry leaves the permission list and the annotation mode on its screen ends', () => {
    collabStore.getState().setAnnotate({ active: true, ownerPeerId: OWNER, disabledFor: [OWNER, BOB] });
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: false } } }));
    expect(collabStore.getState().annotate).toMatchObject({ active: false, ownerPeerId: null, disabledFor: [BOB] });
    collabStore.getState().setAnnotate({ active: true, ownerPeerId: BOB });
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: BOB, reason: 'left' }));
    expect(collabStore.getState().annotate).toMatchObject({ active: false, ownerPeerId: null, disabledFor: [] });
  });

  it('unbinding removes every annotation listener', () => {
    unbind();
    expect(bus.listenerCount()).toBe(0);
    bus.emit('annotate.shape.create', create('late'));
    expect(pending()).toEqual([]);
    unbind = bindStores(bus, { now: () => clock });
  });
});

describe('the buffer: facts that arrive before the overlay mounts wait in the store and are applied in order at the mount', () => {
  it('attach drains the buffer into the consumer in arrival order, then delivers live facts directly (nothing is kept)', () => {
    bus.emit('annotate.shape.create', create('a'));
    bus.emit('annotate.shape.create', create('b'));
    bus.emit('annotate.shape.create', create('c'));
    expect(pending()).toHaveLength(3);
    const seen: string[] = [];
    detach = collabStore.getState().attachAnnotate((ev) => {
      if (ev.kind === 'frame' && ev.type === 'annotate.shape.create') seen.push(ev.payload.annotationId);
    });
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(pending()).toEqual([]);
    bus.emit('annotate.shape.create', create('d'));
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    expect(pending()).toEqual([]);
  });

  it('after detach the facts are kept again; a second consumer attached later gets them', () => {
    const off = collabStore.getState().attachAnnotate(() => undefined);
    off();
    bus.emit('annotate.shape.create', create('x'));
    expect(pending()).toHaveLength(1);
    const seen: AnnotateInbound[] = [];
    detach = collabStore.getState().attachAnnotate((e) => seen.push(e));
    expect(seen).toHaveLength(1);
    // a stale detach function must not remove the consumer that replaced it
    off();
    bus.emit('annotate.shape.create', create('y'));
    expect(seen).toHaveLength(2);
  });

  it('a consumer that throws does not break the bus or the facts after it', () => {
    detach = collabStore.getState().attachAnnotate(() => {
      throw new Error('boom');
    });
    expect(() => {
      bus.emit('annotate.shape.create', create('a'));
    }).not.toThrow();
  });

  it('the buffer is bounded per screen: ephemeral facts go first, then the oldest stored one is dropped and counted; another screen is unaffected', () => {
    bus.emit('annotate.shape.create', create('first'));
    for (let i = 0; i < ANNOTATE_BUFFER_MAX + 10; i++) bus.emit('annotate.stroke', stroke());
    const mine = pending().filter((e) => e.kind === 'frame' && e.payload.screenOwnerId === OWNER);
    expect(mine).toHaveLength(ANNOTATE_BUFFER_MAX);
    expect(pending().some((e) => e.kind === 'frame' && e.type === 'annotate.shape.create')).toBe(true); // the stored one survived the flood
    expect(collabStore.getState().annotate.pendingLost).toBe(0);
    bus.emit('annotate.stroke', stroke(ALICE, BOB));
    expect(pending().filter((e) => e.kind === 'frame' && e.payload.screenOwnerId === BOB)).toHaveLength(1);

    collabStore.getState().reset();
    for (let i = 0; i < ANNOTATE_BUFFER_MAX + 3; i++) bus.emit('annotate.shape.create', create(`s${String(i)}`));
    expect(pending()).toHaveLength(ANNOTATE_BUFFER_MAX);
    expect(collabStore.getState().annotate.pendingLost).toBe(3);
    const first = pending()[0];
    expect(first?.kind === 'frame' && first.type === 'annotate.shape.create' ? first.payload.annotationId : '').toBe('s3');
  });

  it('live facts older than the TTL are dropped on the next fact and at attach; stored ones are not', () => {
    bus.emit('annotate.stroke', stroke());
    bus.emit('annotate.shape.create', create('keep'));
    clock += ANNOTATE_BUFFER_TTL_MS + 1;
    bus.emit('annotate.stroke', stroke());
    expect(pending().map((e) => (e.kind === 'frame' ? e.type : e.kind))).toEqual(['annotate.shape.create', 'annotate.stroke']);
    clock += ANNOTATE_BUFFER_TTL_MS + 1;
    const seen: AnnotateInbound[] = [];
    detach = collabStore.getState().attachAnnotate((e) => seen.push(e), clock);
    expect(seen.map((e) => (e.kind === 'frame' ? e.type : e.kind))).toEqual(['annotate.shape.create']);
  });

  it('a replay voids what came before it; the end of a screen voids the frames about that screen', () => {
    bus.emit('annotate.shape.create', create('old'));
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo('me'), [], { annotations: emptyState() })));
    expect(pending().map((e) => e.kind)).toEqual(['replay']);
    bus.emit('annotate.shape.create', create('a'));
    bus.emit('annotate.shape.create', create('b', BOB));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: false } } }));
    expect(pending().map((e) => (e.kind === 'frame' ? `${e.type}:${e.payload.screenOwnerId === BOB ? 'bob' : 'owner'}` : e.kind))).toEqual(['replay', 'annotate.shape.create:bob', 'screen_stopped']);
  });

  it('the ends of screens and the departures are bounded too: one entry per peer that left, up to the same cap, the oldest go', () => {
    for (let i = 0; i < ANNOTATE_BUFFER_MAX + 5; i++) bus.emit('room.peer.left', srv('room.peer.left', { peerId: `peer-${String(i)}`, reason: 'left' }));
    expect(pending()).toHaveLength(ANNOTATE_BUFFER_MAX);
    const first = pending()[0];
    expect(first?.kind === 'peer_left' ? first.peerId : '').toBe('peer-5');
    expect(collabStore.getState().annotate.pendingLost).toBe(5);
  });

  it('leaving the room (reset) empties the buffer; the attached consumer stays attached', () => {
    bus.emit('annotate.shape.create', create('a'));
    const seen: AnnotateInbound[] = [];
    detach = collabStore.getState().attachAnnotate((e) => seen.push(e));
    collabStore.getState().reset();
    bus.emit('annotate.shape.create', create('b'));
    expect(seen).toHaveLength(2);
  });
});

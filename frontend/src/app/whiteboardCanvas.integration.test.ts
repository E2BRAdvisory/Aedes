/**
 * The canvas on the REAL board engine of P5-T05 (WhiteboardSync + WhiteboardModel over an event bus and a signaling stub),
 * Fabric faked: what a drawing becomes on the wire, and what the canvas does with frames that arrive.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildWhiteboard, setWhiteboard, type WbPointerView } from './services';
import { createEventBus } from '../core/events/EventBus';
import { WbObjectMaxBytes } from '../core/signaling/protocol.gen';
import { collabStore } from '../store/collabStore';
import { roomStore } from '../store/roomStore';
import { WhiteboardController } from '../features/whiteboard/controller';
import { createImageService, type DecodedImage, type ImageEnv } from '../features/whiteboard/images';
import type { FakeCanvas} from '../features/whiteboard/testing';
import { createFakeFabric, FakeObject, pointerAt, settle, type FakeFabric } from '../features/whiteboard/testing';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const ROOM = 'room-1';
let seq = 0;

afterEach(() => {
  collabStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, clavis: { enabled: false, fingerprint: null } });
  setWhiteboard(null);
});

function rig(images?: Parameters<typeof buildWhiteboard>[0]['images']) {
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  const request = vi.fn<(type: string, payload: unknown) => Promise<unknown>>(() => Promise.resolve({ kind: 'ack', result: { version: 9 } }));
  const handle = buildWhiteboard({ bus, client: { request, send: vi.fn(() => true) } as never, ...(images ? { images } : {}) });
  const emit = (type: string, payload: unknown, senderId?: string): void => {
    bus.emit(type as never, { id: `0190a5c2-7e00-7000-8000-${String(++seq).padStart(12, '0')}`, type, payload, timestamp: 1, ...(senderId ? { senderId } : {}) } as never);
  };
  roomStore.setState({ selfPeerId: SELF, role: 'guest' });
  emit('room.joined', { roomId: ROOM, wb: { version: 0, objectCount: 0, locked: false, participantNames: false, open: true } });
  emit('wb.snapshot', { snapshotId: 's', version: 0, part: 1, parts: 1, meta: { version: 0, objectCount: 0, locked: false, participantNames: false, open: true }, objects: [] });
  const fabric: FakeFabric = createFakeFabric();
  const controller = new WhiteboardController({ canvasElement: document.createElement('canvas'), fabric, api: handle.api, images: createImageService(browserLikeEnv()), notify: () => undefined });
  const canvas = fabric.canvases[0] as unknown as FakeCanvas;
  return { bus, request, handle, emit, fabric, controller, canvas };
}

function browserLikeEnv(): ImageEnv {
  return {
    decode: () => Promise.resolve({ width: 100, height: 100 } as DecodedImage),
    encode: (_i, w, h, type) => `data:${type === 'image/jpeg' ? 'image/jpeg' : 'image/webp'};base64,${'A'.repeat(Math.round(w * h * 0.1))}`,
    readAsDataUrl: () => Promise.resolve(null),
    fetchBlob: () => Promise.resolve(null),
  };
}

const upsertsOf = (t: ReturnType<typeof rig>): { objectId: string; object: Record<string, unknown> }[] =>
  t.request.mock.calls.filter(([type]) => type === 'wb.object.upsert').map(([, payload]) => payload as { objectId: string; object: Record<string, unknown> });

describe('outgoing: from the canvas to the wire', () => {
  it('a drawn rectangle becomes a wb.object.upsert whose object is the sanitised, lower-case-typed Fabric object', async () => {
    const t = rig();
    t.controller.setTool('rect');
    t.canvas.fire('mouse:down', pointerAt(10, 10));
    t.canvas.fire('mouse:up', pointerAt(110, 70));
    await settle(40);
    const [sent] = upsertsOf(t);
    expect(sent?.object).toMatchObject({ type: 'rect', left: 10, top: 10, width: 100, height: 60 });
    expect(sent?.object).not.toHaveProperty('version');
    expect(sent?.objectId).toMatch(/^[A-Za-z0-9:_.-]{1,200}$/);
  });

  it('Fabric 6 class names are normalised before the upsert (IText -> i-text), at every depth', async () => {
    const t = rig();
    await t.controller.boardBridge.addNew(new FakeObject('IText', { text: 'hi', shadow: { type: 'Shadow', color: 'rgba(0,0,0,.3)' } }));
    await settle(40);
    const [sent] = upsertsOf(t);
    expect(sent?.object['type']).toBe('i-text');
  });

  it('an object over 512 KiB is refused, not sent, and disappears from the canvas', async () => {
    const t = rig();
    const big = new FakeObject('rect', { fill: 'x'.repeat(WbObjectMaxBytes + 10) });
    const r = await t.controller.boardBridge.addNew(big);
    await settle(40);
    expect(r).toMatchObject({ ok: false });
    expect(upsertsOf(t)).toEqual([]);
    expect(t.canvas.getObjects()).toEqual([]);
  });

  it('an image over the budget is reduced BEFORE the upsert (R3): the wire carries at most 512 KiB', async () => {
    const env: ImageEnv = {
      decode: () => Promise.resolve({ width: 3000, height: 3000 } as DecodedImage),
      encode: (_i, w, h) => `data:image/jpeg;base64,/9j/${'A'.repeat(Math.round(w * h * 0.05) * 4)}`,
      readAsDataUrl: () => Promise.resolve(null),
      fetchBlob: () => Promise.resolve(null),
    };
    const svc = createImageService(env);
    const t = rig({ blobToDataUrl: (s) => svc.blobToDataUrl(s), reduceImage: (r) => svc.reduceImage(r) });
    const src = `data:image/jpeg;base64,/9j/${'A'.repeat(900_000)}`;
    const image = new FakeObject('image', { src, width: 3000, height: 3000, scaleX: 0.2, scaleY: 0.2 });
    const r = await t.controller.boardBridge.addNew(image);
    await settle(60);
    expect(r.ok).toBe(true);
    const [sent] = upsertsOf(t);
    expect(JSON.stringify(sent?.object).length).toBeLessThanOrEqual(WbObjectMaxBytes);
    expect(String(sent?.object['src']).length).toBeLessThan(src.length);
    // the object keeps its size on the board: the scale grew by what the bitmap shrank
    expect(Number(sent?.object['width']) * Number(sent?.object['scaleX'])).toBeCloseTo(600, 0);
  });

  it('without the image functions in the wiring an oversized image is refused (and the canvas drops it), never sent whole', async () => {
    const t = rig();
    const image = new FakeObject('image', { src: `data:image/png;base64,${'A'.repeat(700_000)}`, width: 10, height: 10 });
    const r = await t.controller.boardBridge.addNew(image);
    await settle(40);
    expect(r.ok).toBe(false);
    expect(upsertsOf(t)).toEqual([]);
    expect(t.canvas.getObjects()).toEqual([]);
  });

  it('a locked board refuses a guest: the object does not stay on the canvas', async () => {
    const t = rig();
    collabStore.getState().applyWbAction({ locked: true });
    const r = await t.controller.boardBridge.addNew(new FakeObject('rect'));
    await settle(40);
    expect(r).toEqual({ ok: false, code: 'wb.locked' });
    expect(t.canvas.getObjects()).toEqual([]);
  });
});

describe('incoming: from the wire to the canvas', () => {
  it('shows what the hub announces, and nothing that the sanitiser refuses (private image host, script-like source)', async () => {
    const t = rig();
    const from = (objectId: string, object: unknown, version: number): void => {
      t.emit('wb.object.upsert', { objectId, object, version, authorId: BOB, authorName: 'Bob' }, BOB);
    };
    t.emit('wb.snapshot.get', {}, BOB); // unrelated frame: ignored
    from('ok', { type: 'rect', left: 5, width: 20, height: 20 }, 1);
    from('private', { type: 'image', src: 'https://127.0.0.1/a.png', width: 5, height: 5 }, 2);
    from('local', { type: 'image', src: 'https://localhost/a.png', width: 5, height: 5 }, 3);
    from('script', { type: 'image', src: 'javascript:alert(1)', width: 5, height: 5 }, 4);
    from('svg', { type: 'image', src: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', width: 5, height: 5 }, 5);
    from('public', { type: 'image', src: 'https://images.example.com/a.png', width: 5, height: 5 }, 6);
    await settle(40);
    const ids = t.canvas.getObjects().map((o) => t.controller.boardBridge.idOf(o));
    expect(ids).toEqual(['ok', 'public']);
  });

  it('a remote edit replaces the object in place and a remote delete removes it', async () => {
    const t = rig();
    t.emit('wb.object.upsert', { objectId: 'a', object: { type: 'rect', left: 1 }, version: 1, authorId: BOB, authorName: 'Bob' }, BOB);
    t.emit('wb.object.upsert', { objectId: 'b', object: { type: 'rect', left: 2 }, version: 2, authorId: BOB, authorName: 'Bob' }, BOB);
    await settle(40);
    t.emit('wb.object.upsert', { objectId: 'a', object: { type: 'rect', left: 99 }, version: 3, authorId: BOB, authorName: 'Bob' }, BOB);
    await settle(40);
    expect(t.canvas.getObjects().map((o) => [t.controller.boardBridge.idOf(o), o['left']])).toEqual([['a', 99], ['b', 2]]);
    t.emit('wb.object.remove', { objectId: 'a', version: 4 }, BOB);
    await settle(40);
    expect(t.canvas.getObjects().map((o) => t.controller.boardBridge.idOf(o))).toEqual(['b']);
  });

  it('a clear by the hub empties the canvas; the pointers of the others come from the model', async () => {
    const t = rig();
    t.emit('wb.object.upsert', { objectId: 'a', object: { type: 'rect' }, version: 1, authorId: BOB, authorName: 'Bob' }, BOB);
    await settle(40);
    t.emit('wb.action', { action: 'clear', version: 2 }, BOB);
    await settle(40);
    expect(t.canvas.getObjects()).toEqual([]);
    collabStore.getState().applyWbAction({ participantNames: true });
    t.emit('wb.pointer', { x: 3, y: 4, active: true }, BOB);
    expect(t.handle.api.pointers.getSnapshot().map((p: WbPointerView) => [p.peerId, p.x, p.y])).toEqual([[BOB, 3, 4]]);
  });

  it('leaving the room (room.exit) ends the model; disposing the controller leaves no listener on the bus or the canvas', () => {
    const t = rig();
    t.controller.dispose();
    expect(t.canvas.listenerCount()).toBe(0);
    t.emit('room.exit', { reason: 'user' });
    t.handle.dispose();
    expect(t.bus.listenerCount()).toBe(0);
  });
});

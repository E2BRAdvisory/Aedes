import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../core/events/EventBus';
import { SignalingRequestError } from '../core/signaling/ack';
import { collabStore } from '../store/collabStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { peerInfo } from '../store/testing';
import { buildWhiteboard, clavisService, getWhiteboard, setWhiteboard, type WhiteboardApi } from './services';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const ROOM = 'room-1';

const meta = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ version: 0, objectCount: 0, locked: false, participantNames: false, open: false, ...o });

let seq = 0;
function rig(through?: (type: string, payload: unknown) => Promise<unknown>) {
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  const request = vi.fn<(type: string, payload: unknown) => Promise<unknown>>(through ?? (() => Promise.resolve({ kind: 'ack', result: { version: 4 } })));
  const send = vi.fn(() => true);
  const handle = buildWhiteboard({ bus, client: { request, send } as never });
  const emit = (type: string, payload: unknown, senderId?: string): void => {
    bus.emit(type as never, { id: `0190a5c2-7e00-7000-8000-${String(++seq).padStart(12, '0')}`, type, payload, timestamp: 1, ...(senderId ? { senderId } : {}) } as never);
  };
  return { bus, request, send, handle, emit };
}

afterEach(() => {
  clavisService.reset({ forget: true });
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  collabStore.getState().reset();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, clavis: { enabled: false, fingerprint: null } });
  setWhiteboard(null);
});

describe('whiteboard facade (P5-T05)', () => {
  it('is inert until the wiring registers the engine: an empty board, every command refused', async () => {
    const w = getWhiteboard();
    expect(w.active).toBe(false);
    expect(w.ordered()).toEqual([]);
    expect(w.entry('x')).toBeUndefined();
    expect(w.pointers.getSnapshot()).toEqual([]);
    expect(w.pointers.getSnapshot()).toBe(w.pointers.getSnapshot());
    expect(await w.upsert('a', { type: 'rect' })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await w.remove('a')).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await w.action({ action: 'lock' })).toEqual({ ok: false, code: 'client.disconnected' });
    w.pointer(1, 1, true);
    w.beginEdit('a');
    w.endEdit('a', true);
    w.requestSnapshot();
    w.subscribe(() => undefined)();
    expect(w.newObjectId()).toMatch(/^[A-Za-z0-9:_.-]{1,200}$/);
    const real = {} as WhiteboardApi;
    expect(setWhiteboard(real)).not.toBe(real);
    expect(getWhiteboard()).toBe(real);
    setWhiteboard(null);
    expect(getWhiteboard().active).toBe(false);
  });

  it('mirrors version, count, sync state and unreadable objects into collabStore; the snapshot metadata sets the flags', () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 5, objectCount: 2 }) });
    expect(collabStore.getState().whiteboard).toMatchObject({ sync: 'loading', version: 5 });
    t.emit('wb.snapshot', {
      snapshotId: 's1',
      version: 5,
      part: 1,
      parts: 1,
      meta: meta({ version: 5, objectCount: 2, locked: true, participantNames: true, open: true, bgColor: '#112233' }),
      objects: [{ objectId: 'a', object: { type: 'rect' }, version: 1, authorId: BOB, authorName: 'Bob' }],
    });
    expect(collabStore.getState().whiteboard).toMatchObject({
      sync: 'ready', version: 5, objectCount: 1, unreadable: 1, open: true, locked: true, participantNames: true, bg: '#112233',
    });
    expect(t.handle.api.ordered().map(([id]) => id)).toEqual(['a']);
    expect(t.handle.api.entry('a')?.body).toEqual({ type: 'rect' });
  });

  it('commands go through the sync: an upsert is shown at once, sent, and settled; the store follows', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 3 }) });
    const id = t.handle.api.newObjectId();
    const seen: string[] = [];
    t.handle.api.subscribe((c) => seen.push(c.kind));
    const p = t.handle.api.upsert(id, { type: 'Rect', left: 3 });
    for (let i = 0; i < 24; i++) await Promise.resolve(); // the object is prepared in a few microtasks
    expect(seen).toEqual(['upsert']);
    expect(t.request).toHaveBeenCalledWith('wb.object.upsert', { objectId: id, object: { type: 'rect', left: 3 } });
    expect(await p).toEqual({ ok: true, version: 4 });
    t.emit('wb.object.upsert', { objectId: id, version: 4, authorId: SELF, authorName: 'me', object: { type: 'rect', left: 3 } }, SELF);
    expect(collabStore.getState().whiteboard).toMatchObject({ version: 4, objectCount: 1 });
  });

  it('knows who may draw: a locked board refuses a guest and lets a presenter through', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    peersStore.getState().setPeers(peerInfo(SELF), [peerInfo(BOB)]);
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 0 }) });
    t.emit('wb.action', { action: 'lock' }, BOB); // bindings are not wired here: set the flag the way they do
    collabStore.getState().applyWbAction({ locked: true });
    roomStore.getState().setRole('guest');
    expect(await t.handle.api.upsert('a', { type: 'rect' })).toEqual({ ok: false, code: 'wb.locked' });
    expect(await t.handle.api.action({ action: 'unlock' })).toEqual({ ok: false, code: 'auth.forbidden' });
    roomStore.getState().setRole('presenter');
    const p = t.handle.api.action({ action: 'unlock' });
    expect(await p).toEqual({ ok: true, version: 4 });
    expect(t.request).toHaveBeenCalledWith('wb.action', { action: 'unlock' });
  });

  it('a room with #clavis uses the sealed budget', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF, clavis: { enabled: true, fingerprint: 'x' } });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 0 }) });
    const bytes = new Uint8Array(330_000);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const big = { type: 'image', src: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }; // about 440 KB: fits plain, not sealed
    expect(await t.handle.api.upsert('img', big)).toEqual({ ok: false, code: 'wb.too_large' });
    roomStore.setState({ clavis: { enabled: false, fingerprint: null } });
    expect((await t.handle.api.upsert('img', big)).ok).toBe(true);
  });

  it('shows remote pointers with the name of the peer from the peers store', () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    peersStore.getState().setPeers(peerInfo(SELF), [peerInfo(BOB, { displayName: 'Bob' })]);
    t.emit('room.joined', { roomId: ROOM, wb: meta({ participantNames: true }) });
    collabStore.getState().applyWbAction({ participantNames: true });
    t.emit('wb.pointer', { x: 1, y: 2, active: true }, BOB);
    expect(t.handle.api.pointers.getSnapshot()).toEqual([{ peerId: BOB, name: 'Bob', x: 1, y: 2 }]);
  });

  it('room.exit and dispose release everything; both are idempotent', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 0 }) });
    t.emit('room.exit', { reason: 'user' });
    t.handle.dispose();
    t.handle.dispose();
    expect(t.bus.listenerCount()).toBe(0);
    expect(await t.handle.api.upsert('a', { type: 'rect' })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(t.request).not.toHaveBeenCalled();
  });

  it('a refusal of the hub comes back as a result, not as an exception', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 0 }) });
    t.request.mockRejectedValueOnce(new SignalingRequestError('wb.object_limit', 'full'));
    expect(await t.handle.api.upsert('a', { type: 'rect' })).toEqual({ ok: false, code: 'wb.object_limit' });
    expect(t.handle.api.entry('a')).toBeUndefined();
  });
});

describe('a room that expects a key stays closed while the key is not ready (pending) or could not be derived (error)', () => {
  const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
  const KEY_ROOM = 'ae-room-1';
  const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
  const hostile = { objectId: 'p', object: { type: 'i-text', text: 'from the server' }, version: 2, authorId: BOB, authorName: 'Bob' };

  /** What the signaling client does with the relay codec: seal the frame or refuse it (`client.disconnected`), never send it in clear. */
  function throughCodec(sent: unknown[]) {
    return async (type: string, payload: unknown): Promise<unknown> => {
      const codec = clavisService.relayCodec();
      try {
        const frame = { id: ID, type, payload, timestamp: 1 } as never;
        sent.push(codec?.wrap ? await codec.wrap(frame) : frame);
      } catch {
        throw new SignalingRequestError('client.disconnected', 'the room key is not available');
      }
      return { kind: 'ack', result: { version: 3 } };
    };
  }

  async function expectKey(): Promise<void> {
    window.history.replaceState(null, '', `/join/${KEY_ROOM}#clavis=${KEY}`);
    await clavisService.capture(KEY_ROOM);
  }

  it('pending: nothing that was not opened is drawable, the budget is the sealed one, and what leaves is sealed', async () => {
    await expectKey();
    expect(clavisService.getSnapshot().status).toBe('pending');
    expect(roomStore.getState().clavis.enabled).toBe(false); // what the old condition looked at
    const sent: unknown[] = [];
    const t = rig(throughCodec(sent));
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: KEY_ROOM, wb: meta({ version: 1 }) });
    t.emit('wb.object.upsert', hostile, BOB);
    expect(t.handle.api.entry('p')).toMatchObject({ body: null, opaque: 'invalid' });
    const bytes = new Uint8Array(330_000);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const big = { type: 'image', src: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }; // fits plain, not sealed
    expect(await t.handle.api.upsert('img', big)).toEqual({ ok: false, code: 'wb.too_large' });
    expect(sent).toEqual([]);
    // a small object waits for the key, then leaves SEALED
    expect(await t.handle.api.upsert('a', { type: 'rect', left: 1 })).toEqual({ ok: true, version: 3 });
    expect(JSON.stringify(sent)).not.toContain('"left"');
    expect((sent[0] as { payload: { object: { enc?: string } } }).payload.object.enc).toBe('A256GCM');
  });

  it('error (the key could not be derived): the same barrier, and an upsert fails as a result without anything leaving', async () => {
    vi.spyOn(crypto.subtle, 'importKey').mockRejectedValue(new Error('no webcrypto'));
    await expectKey();
    expect(clavisService.getSnapshot().status).toBe('error');
    const sent: unknown[] = [];
    const t = rig(throughCodec(sent));
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: KEY_ROOM, wb: meta({ version: 1 }) });
    t.emit('wb.object.upsert', hostile, BOB);
    expect(t.handle.api.entry('p')).toMatchObject({ body: null, opaque: 'invalid' });
    expect(await t.handle.api.upsert('a', { type: 'rect', left: 1 })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(sent).toEqual([]);
    expect(t.handle.api.entry('a')).toBeUndefined(); // shown for a moment, then taken back
  });

  it('a room without a key, and a key that was ignored as malformed, are not affected', async () => {
    const t = rig();
    roomStore.setState({ selfPeerId: SELF });
    t.emit('room.joined', { roomId: ROOM, wb: meta({ version: 1 }) });
    t.emit('wb.object.upsert', hostile, BOB);
    expect(t.handle.api.entry('p')?.body).toEqual({ type: 'i-text', text: 'from the server' });
    window.history.replaceState(null, '', `/join/${KEY_ROOM}#clavis=not-a-key`);
    await clavisService.capture(KEY_ROOM);
    expect(clavisService.getSnapshot().status).toBe('invalid');
    t.emit('wb.object.upsert', { ...hostile, objectId: 'q', version: 3 }, BOB);
    expect(t.handle.api.entry('q')?.body).toEqual({ type: 'i-text', text: 'from the server' });
  });
});

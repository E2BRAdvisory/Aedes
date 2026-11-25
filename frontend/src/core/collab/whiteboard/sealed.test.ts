/**
 * The whiteboard over the relay codec of `#clavis` (P4-T18): the codec seals what leaves and opens what arrives, the
 * whiteboard sees plaintext. These tests run the REAL codec and key against the sizes and the model of P5-T05.
 */
import { describe, expect, it } from 'vitest';

import { ClavisKey } from '../../crypto/clavis';
import { createEventBus } from '../../events/EventBus';
import { isSealedShape } from '../../signaling/payloads';
import { createSealingRelayCodec } from '../../signaling/codec';
import { WbObjectMaxBytes, type ClientToServer, type ServerToClient } from '../../signaling/protocol.gen';
import { objectBudget, prepareObject, sealedObjectBudget } from './sanitize';
import { WhiteboardSync, type WbClock, type WbPort } from './sync';
import { utf8Length } from '../../signaling/payloads';

const RAW = Uint8Array.from({ length: 32 }, (_, i) => i);
const ROOM = 'ae-room-1';
const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';

const frame = (type: string, payload: unknown): ClientToServer => ({ id: ID, type, payload, timestamp: 1 }) as unknown as ClientToServer;
const deliver = (f: ClientToServer, extra: Record<string, unknown> = {}): ServerToClient => ({ ...f, senderId: BOB, ...extra }) as unknown as ServerToClient;

/** A plain object whose JSON is exactly `bytes` long (strings stay under the 10 000 code point limit). */
function objectOf(bytes: number): Record<string, unknown> {
  const o: Record<string, unknown> = { type: 'rect' };
  for (let i = 0; bytes - utf8Length(JSON.stringify({ ...o, z: '' })) > 9000; i++) o[`k${String(i).padStart(3, '0')}`] = 'a'.repeat(9000);
  o['z'] = 'a'.repeat(bytes - utf8Length(JSON.stringify({ ...o, z: '' })));
  return o;
}

describe('the size budget of a sealed object matches what ClavisKey.seal accepts', () => {
  it('an object of exactly the budget seals within the limit of the type; a few bytes more are refused by the sealer', async () => {
    const key = await ClavisKey.derive(RAW, ROOM);
    const budget = sealedObjectBudget();
    const fits = objectOf(budget);
    expect(utf8Length(JSON.stringify(fits))).toBe(budget);
    const sealed = await key.seal('wb', 'obj', fits, WbObjectMaxBytes);
    expect(JSON.stringify(sealed).length).toBeLessThanOrEqual(WbObjectMaxBytes);
    // not needlessly strict: the margin is a handful of bytes, not kilobytes
    await expect(key.seal('wb', 'obj', objectOf(budget + 12), WbObjectMaxBytes)).rejects.toThrow(/size limit/);
    await expect(key.seal('wb', 'obj', objectOf(budget + 3000), WbObjectMaxBytes)).rejects.toThrow(/size limit/);
  });

  it('prepareObject with the sealed budget accepts exactly the objects the codec can seal', async () => {
    const key = await ClavisKey.derive(RAW, ROOM);
    const codec = createSealingRelayCodec(key);
    const ok = await prepareObject(objectOf(sealedObjectBudget()), { maxBytes: objectBudget(true) });
    expect(ok.ok).toBe(true);
    const out = (await codec.wrap?.(frame('wb.object.upsert', { objectId: 'o', object: ok.ok ? ok.body : {} }))) as unknown as { payload: { object: { enc?: string } } };
    expect(out.payload.object.enc).toBe('A256GCM');
    const tooBig = await prepareObject(objectOf(sealedObjectBudget() + 1), { maxBytes: objectBudget(true) });
    expect(tooBig).toMatchObject({ ok: false, code: 'too_large' });
    // the same object is fine in a room without a key
    expect((await prepareObject(objectOf(sealedObjectBudget() + 1), { maxBytes: objectBudget(false) })).ok).toBe(true);
  });
});

describe('sealed objects through the model', () => {
  // a clock whose time only moves when told: the spacing of snapshot requests is counted on it
  const timers: { at: number; fn: () => void }[] = [];
  let nowMs = 0;
  const clock: WbClock & { advance(ms: number): void } = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      timers.push({ at: nowMs + ms, fn });
      return timers.length;
    },
    clearTimeout: () => undefined,
    advance: (ms) => {
      nowMs += ms;
      for (const t of timers.splice(0).filter((x) => x.at <= nowMs)) t.fn();
    },
  };

  async function rig() {
    const key = await ClavisKey.derive(RAW, ROOM);
    const stranger = await ClavisKey.derive(Uint8Array.from({ length: 32 }, (_, i) => 7 + i), ROOM);
    const failures: string[] = [];
    const codec = createSealingRelayCodec(key, { onFailure: (i) => failures.push(`${i.type}:${i.reason}`) });
    const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
    const requests: { type: string; payload: unknown }[] = [];
    const sync = new WhiteboardSync({
      bus,
      client: {
        request: (type: string, payload: unknown) => {
          requests.push({ type, payload });
          return new Promise(() => undefined);
        },
        send: () => true,
      } as unknown as WbPort,
      env: { selfId: () => SELF, isPresenter: () => false, locked: () => false, participantNames: () => false, sealed: () => true, nameOf: () => undefined },
      clock,
    });
    /** What the signaling client does: unwrap, then publish on the bus. */
    const receive = async (type: string, payload: unknown, senderId = BOB): Promise<void> => {
      const out = await codec.unwrap?.(deliver(frame(type, payload), { senderId }));
      if (out) bus.emit(type as never, out as never);
    };
    return { key, stranger, codec, bus, sync, failures, receive, requests };
  }
  const meta = (o: Record<string, unknown> = {}): unknown => ({ version: 5, objectCount: 3, locked: false, participantNames: false, open: false, ...o });
  const sealedObj = async (k: ClavisKey, id: string, body: unknown, version: number): Promise<unknown> => ({
    objectId: id,
    object: await k.seal('wb', id, body, WbObjectMaxBytes),
    version,
    authorId: BOB,
    authorName: 'Bob',
  });

  it('a snapshot: the codec opens what it can; the model gets plaintext, and keeps what did not open as an opaque entry (counted)', async () => {
    const t = await rig();
    t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta() }, timestamp: 1 } as never);
    await t.receive('wb.snapshot', {
      snapshotId: 's1',
      version: 5,
      part: 1,
      parts: 1,
      meta: meta(),
      objects: [await sealedObj(t.key, 'a', { type: 'rect', left: 1 }, 1), await sealedObj(t.stranger, 'b', { type: 'rect', left: 2 }, 2), await sealedObj(t.key, 'c', { type: 'circle' }, 3)],
    });
    expect(t.sync.model.ordered().map(([id]) => id)).toEqual(['a', 'b', 'c']);
    expect(t.sync.model.get('c')?.body).toEqual({ type: 'circle' });
    expect(t.sync.model.get('a')?.body).toEqual({ type: 'rect', left: 1 });
    expect(t.sync.model.get('b')).toMatchObject({ body: null, opaque: 'sealed', version: 2, authorId: BOB });
    expect(t.sync.model.stats()).toEqual({ objects: 2, opaque: 1, missing: 0 });
    expect(t.failures).toEqual(['wb.snapshot:other_key']);
    expect(t.sync.model.status).toBe('ready');
  });

  it('what a client sends is what another client opens: Fabric 6 names are normalised BEFORE sealing (the receiving rules refuse `Rect`)', async () => {
    const t = await rig();
    t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
    void t.sync.upsert('n1', { type: 'Group', objects: [{ type: 'IText', text: 'hi', version: '6.0.0' }, { type: 'Rect' }] });
    for (let i = 0; i < 24; i++) await Promise.resolve(); // the object is prepared in a few microtasks
    const sent = t.requests.find((r) => r.type === 'wb.object.upsert');
    expect(sent).toBeDefined();
    const wire = (await t.codec.wrap?.(frame('wb.object.upsert', sent?.payload))) as unknown as { payload: { object: { enc?: string } } };
    expect(wire.payload.object.enc).toBe('A256GCM');
    const opened = (await t.codec.unwrap?.(deliver(wire as unknown as ClientToServer))) as unknown as { payload: { object: unknown } } | null;
    expect(opened?.payload.object).toEqual({ type: 'group', objects: [{ type: 'i-text', text: 'hi' }, { type: 'rect' }] });
    // the raw Fabric 6 serialisation breaks the receiving rules: the other side gets an inert object, never the content
    const raw = (await t.codec.wrap?.(frame('wb.object.upsert', { objectId: 'n2', version: 3, authorId: BOB, authorName: 'B', object: { type: 'Rect' } }))) as unknown as ClientToServer;
    const inert = (await t.codec.unwrap?.(deliver(raw))) as unknown as { payload: { object: unknown } } | null;
    expect(inert?.payload.object).toEqual({});
  });

  it('a live object opens before the model sees it; one that does not open arrives as an opaque entry: no hole in the versions, no snapshot', async () => {
    const t = await rig();
    t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
    await t.receive('wb.object.upsert', await sealedObj(t.key, 'a', { type: 'rect' }, 2));
    expect(t.sync.model.get('a')?.body).toEqual({ type: 'rect' });
    await t.receive('wb.object.upsert', await sealedObj(t.stranger, 'x', { type: 'rect' }, 3));
    expect(t.sync.model.get('x')).toMatchObject({ body: null, opaque: 'sealed', version: 3, authorId: BOB });
    expect(t.sync.model.version).toBe(3);
    await t.receive('wb.object.upsert', await sealedObj(t.key, 'b', { type: 'rect' }, 4));
    expect(t.sync.model.status).toBe('ready');
    expect(t.sync.model.get('b')?.body).toEqual({ type: 'rect' });
    expect(t.sync.model.stats()).toMatchObject({ objects: 2, opaque: 1 });
    expect(t.failures).toEqual(['wb.object.upsert:other_key']);
    expect(t.requests.filter((r) => r.type === 'wb.snapshot.get')).toHaveLength(0);
  });

  it('a member that keeps sending upserts nobody can open (another key, plaintext, a body that breaks the rules) never makes the others fetch the board again', async () => {
    const t = await rig();
    t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 0 }) }, timestamp: 1 } as never);
    let v = 0;
    for (let i = 0; i < 12; i++) {
      v++;
      const id = `s${String(i)}`;
      if (i % 3 === 0) await t.receive('wb.object.upsert', await sealedObj(t.stranger, id, { type: 'rect' }, v));
      else if (i % 3 === 1) await t.receive('wb.object.upsert', { objectId: id, object: { type: 'rect' }, version: v, authorId: BOB, authorName: 'Bob' });
      else await t.receive('wb.object.upsert', await sealedObj(t.key, id, { type: 'script' }, v));
      clock.advance(5000); // the spacing of snapshot requests: a request would have been made by now
    }
    expect(t.requests.filter((r) => r.type === 'wb.snapshot.get')).toHaveLength(0);
    expect(t.sync.model.version).toBe(12);
    expect(t.sync.model.status).toBe('ready');
    expect(t.sync.model.stats()).toMatchObject({ objects: 0, opaque: 12 });
    expect(t.sync.model.ordered().every(([, e]) => e.body === null)).toBe(true);
  });

  it('plaintext in a room with a key never gets in as content (the codec refuses a downgrade): the entry is opaque', async () => {
    const t = await rig();
    t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
    await t.receive('wb.object.upsert', { objectId: 'a', object: { type: 'rect', left: 5 }, version: 2, authorId: BOB, authorName: 'Bob' });
    expect(t.sync.model.get('a')).toMatchObject({ body: null, opaque: 'invalid', version: 2 });
    expect(t.sync.model.version).toBe(2);
    expect(t.failures).toEqual(['wb.object.upsert:plaintext']);
  });

  describe('a hostile server cannot get plaintext drawn in a room with #clavis', () => {
    const hostile: [string, Record<string, unknown>][] = [
      ['enc that is not an algorithm', { enc: 'none', type: 'i-text', text: 'Server says: pay at https://evil.example' }],
      ['the algorithm with a broken iv and a readable body', { enc: 'A256GCM', iv: 'short', ct: 'x', type: 'rect', fill: '#ff0000' }],
      ['a valid-looking wrapper with a readable member added', { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA', type: 'i-text', text: 'phishing' }],
    ];

    it.each(hostile)('upsert, %s: the codec delivers `{}`, the model an opaque entry, never a body', async (_name, object) => {
      const t = await rig();
      t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
      const frameOf = { objectId: 'a', object, version: 2, authorId: BOB, authorName: 'Bob' };
      const out = (await t.codec.unwrap?.(deliver(frame('wb.object.upsert', frameOf)))) as unknown as { payload: { object: unknown } };
      expect(out.payload.object).toEqual(isSealedShape(object) ? object : {}); // only a well-formed wrapper (ciphertext) may stay
      await t.receive('wb.object.upsert', frameOf);
      const entry = t.sync.model.get('a');
      expect(entry).toMatchObject({ body: null, version: 2 });
      expect(['invalid', 'sealed']).toContain(entry?.opaque); // a wrapper with extra members is still a wrapper: never drawn
      expect(t.sync.model.version).toBe(2);
      expect(t.requests.filter((r) => r.type === 'wb.snapshot.get')).toHaveLength(0);
    });

    it.each(hostile)('snapshot entry, %s: opaque, never a body', async (_name, object) => {
      const t = await rig();
      t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 2, version: 5 }) }, timestamp: 1 } as never);
      await t.receive('wb.snapshot', {
        snapshotId: 's1',
        version: 5,
        part: 1,
        parts: 1,
        meta: meta({ objectCount: 2 }),
        objects: [await sealedObj(t.key, 'ok', { type: 'rect' }, 1), { objectId: 'bad', object, version: 2, authorId: BOB, authorName: 'Bob' }],
      });
      expect(t.sync.model.get('ok')?.body).toEqual({ type: 'rect' });
      expect(t.sync.model.get('bad')?.body).toBeNull();
      expect(t.sync.model.get('bad')?.opaque).not.toBeNull();
      expect(t.sync.model.stats()).toMatchObject({ objects: 1, opaque: 1, missing: 0 });
    });

    it('the legitimate case is unchanged: a well-formed wrapper of another key stays the wrapper, opaque, with no snapshot request', async () => {
      const t = await rig();
      t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
      const frameOf = await sealedObj(t.stranger, 'x', { type: 'rect' }, 2);
      const out = (await t.codec.unwrap?.(deliver(frame('wb.object.upsert', frameOf)))) as unknown as { payload: { object: unknown } };
      expect(out.payload.object).toEqual((frameOf as { object: unknown }).object);
      await t.receive('wb.object.upsert', frameOf);
      expect(t.sync.model.get('x')).toMatchObject({ body: null, opaque: 'sealed' });
      expect(t.requests.filter((r) => r.type === 'wb.snapshot.get')).toHaveLength(0);
    });

    it('second barrier: whatever reaches the model without having been opened by the codec is not drawable in a room with a key', async () => {
      const t = await rig();
      t.bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
      // as if the codec had let a plaintext frame through (a bug, or no codec on this path)
      t.bus.emit('wb.object.upsert', { id: ID, type: 'wb.object.upsert', senderId: BOB, payload: { objectId: 'p', object: { type: 'i-text', text: 'plain' }, version: 2, authorId: BOB, authorName: 'Bob' }, timestamp: 1 } as never);
      expect(t.sync.model.get('p')).toMatchObject({ body: null, opaque: 'invalid' });
      t.bus.emit('wb.snapshot', {
        id: ID,
        type: 'wb.snapshot',
        payload: { snapshotId: 'z', version: 3, part: 1, parts: 1, meta: meta({ objectCount: 1, version: 3 }), objects: [{ objectId: 'q', object: { type: 'rect' }, version: 3, authorId: BOB, authorName: 'Bob' }] },
        timestamp: 1,
      } as never);
      expect(t.sync.model.get('q')).toMatchObject({ body: null, opaque: 'invalid' }); // a snapshot nobody asked for is applied like any other
    });
  });

  it('without a key (no codec) a sealed object stays opaque: in the model, counted, never drawable', () => {
    const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
    const sync = new WhiteboardSync({
      bus,
      client: { request: () => new Promise(() => undefined), send: () => true } as unknown as WbPort,
      env: { selfId: () => SELF, isPresenter: () => false, locked: () => false, participantNames: () => false, sealed: () => false, nameOf: () => undefined },
      clock,
    });
    bus.emit('room.joined', { id: ID, type: 'room.joined', payload: { roomId: ROOM, wb: meta({ objectCount: 0, version: 1 }) }, timestamp: 1 } as never);
    const sealed = { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA', kid: 'abcdef01' };
    bus.emit('wb.object.upsert', { id: ID, type: 'wb.object.upsert', senderId: BOB, payload: { objectId: 'a', object: sealed, version: 2, authorId: BOB, authorName: 'Bob' }, timestamp: 1 } as never);
    expect(sync.model.get('a')).toMatchObject({ body: null, opaque: 'sealed' });
    expect(sync.model.stats()).toMatchObject({ objects: 0, opaque: 1 });
    sync.dispose();
  });
});

import { afterEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../../events/EventBus';
import { SignalingRequestError } from '../../signaling/ack';
import { WbCoordinateMax, type ErrorCode, type WbMeta } from '../../signaling/protocol.gen';
import {
  JOIN_SNAPSHOT_WAIT_MS,
  newObjectId,
  POINTER_MIN_GAP_MS,
  PREPARE_TIMEOUT_MS,
  POINTER_TTL_MS,
  RESYNC_BACKOFF_MS,
  RESYNC_MIN_GAP_MS,
  SNAPSHOT_TIMEOUT_MS,
  WhiteboardSync,
  type WbClock,
  type WbEnv,
  type WbPort,
  type WbSyncState,
} from './sync';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const CAL = '0190a5c2-7e00-7000-8000-00000000f003';
const ROOM = 'room-1';

// ---- doubles ---------------------------------------------------------------------------------------------------------

class FakeClock implements WbClock {
  private t = 1_000_000;
  private seq = 0;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  get pending(): number {
    return this.timers.length;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

interface PendingRequest {
  type: string;
  payload: Record<string, unknown>;
  resolve(result?: unknown): void;
  reject(e: unknown): void;
}

class FakeClient {
  requests: PendingRequest[] = [];
  sent: { type: string; payload: Record<string, unknown> }[] = [];
  sendOk = true;
  request(type: string, payload: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.requests.push({
        type,
        payload: payload as Record<string, unknown>,
        resolve: (result) => {
          resolve({ kind: 'ack', result });
        },
        reject,
      });
    });
  }
  send(type: string, payload: unknown): boolean {
    if (this.sendOk) this.sent.push({ type, payload: payload as Record<string, unknown> });
    return this.sendOk;
  }
  of(type: string): PendingRequest[] {
    return this.requests.filter((r) => r.type === type);
  }
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 24; i++) await Promise.resolve();
};

interface Rig {
  sync: WhiteboardSync;
  bus: EventBus;
  clock: FakeClock;
  client: FakeClient;
  env: WbEnv & { locked_: boolean; names_: boolean; presenter_: boolean; sealed_: boolean; peerNames: Map<string, string> };
  states: WbSyncState[];
  metas: Parameters<NonNullable<ConstructorParameters<typeof WhiteboardSync>[0]['sink']>['meta']>[0][];
  emit(type: string, payload: unknown, senderId?: string): void;
}

const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.sync.dispose();
});

let seq = 0;
function rig(images?: ConstructorParameters<typeof WhiteboardSync>[0]['images']): Rig {
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  const clock = new FakeClock();
  const client = new FakeClient();
  const e = {
    locked_: false,
    names_: true,
    presenter_: false,
    sealed_: false,
    peerNames: new Map<string, string>([[BOB, 'Bob'], [CAL, 'Cal']]),
    selfId: () => SELF,
    isPresenter: () => e.presenter_,
    locked: () => e.locked_,
    participantNames: () => e.names_,
    sealed: () => e.sealed_,
    nameOf: (id: string) => e.peerNames.get(id),
  };
  const states: WbSyncState[] = [];
  const metas: Rig['metas'] = [];
  const sync = new WhiteboardSync({
    bus,
    client: client as unknown as WbPort,
    env: e,
    clock,
    sink: { state: (s) => states.push(s), meta: (m) => metas.push(m) },
    ...(images ? { images } : {}),
  });
  const r: Rig = {
    sync,
    bus,
    clock,
    client,
    env: e,
    states,
    metas,
    emit: (type, payload, senderId) => {
      bus.emit(type as never, { id: `0190a5c2-7e00-7000-8000-${String(++seq).padStart(12, '0')}`, type, payload, timestamp: 1, ...(senderId ? { senderId } : {}) } as never);
    },
  };
  rigs.push(r);
  return r;
}

const meta = (o: Partial<WbMeta> = {}): WbMeta => ({ version: 0, objectCount: 0, locked: false, participantNames: false, open: false, ...o });
const joined = (r: Rig, m: Partial<WbMeta> = {}, roomId = ROOM): void => {
  r.emit('room.joined', { roomId, wb: meta(m) });
};
const stored = (id: string, version: number, object: unknown = { type: 'rect', left: version }, author = BOB): unknown => ({ objectId: id, object, version, authorId: author, authorName: 'Bob' });
const snapshot = (r: Rig, id: string, version: number, objects: unknown[], m: Partial<WbMeta> = {}, n = 1, parts = 1): void => {
  r.emit('wb.snapshot', { snapshotId: id, version, part: n, parts, objects, ...(n === 1 ? { meta: meta({ version, objectCount: objects.length, ...m }) } : {}) });
};
const upsert = (r: Rig, id: string, version: number, object: unknown, sender = BOB): void => {
  r.emit('wb.object.upsert', { objectId: id, version, authorId: sender, authorName: 'x', object }, sender);
};
const ids = (r: Rig): string[] => r.sync.model.ordered().map(([id]) => id);
const lastState = (r: Rig): WbSyncState | undefined => r.states.at(-1);

/** A rig that has joined a board with `a`, `b` and `c` at version 3. */
function ready(): Rig {
  const r = rig();
  joined(r, { version: 3, objectCount: 3 });
  snapshot(r, 's0', 3, [stored('a', 1), stored('b', 2), stored('c', 3)]);
  return r;
}

// ---- tests ------------------------------------------------------------------------------------------------------------

describe('join and snapshot', () => {
  it('mirrors the state of the model into the sink: loading at the join, ready with version and count after the snapshot', () => {
    const r = rig();
    joined(r, { version: 3, objectCount: 2, locked: true });
    expect(lastState(r)).toEqual({ status: 'loading', version: 3, objectCount: 0, unreadable: 0 });
    snapshot(r, 's1', 3, [stored('a', 1), stored('b', 2)], { locked: true, participantNames: true, open: true, bgColor: '#112233' });
    expect(lastState(r)).toEqual({ status: 'ready', version: 3, objectCount: 2, unreadable: 0 });
    expect(r.metas).toEqual([{ open: true, locked: true, participantNames: true, bg: '#112233' }]);
  });

  it('waits for the snapshot the hub pushes after the join, and asks for it only when it does not come', () => {
    const r = rig();
    joined(r, { version: 3, objectCount: 1 });
    r.clock.advance(JOIN_SNAPSHOT_WAIT_MS - 1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(0);
    r.clock.advance(1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    expect(r.client.of('wb.snapshot.get')[0]?.payload).toEqual({});
  });

  it('does not ask when the snapshot arrives in time, nor while its parts are still coming in', () => {
    const a = rig();
    joined(a, { version: 3, objectCount: 1 });
    a.clock.advance(JOIN_SNAPSHOT_WAIT_MS - 10);
    snapshot(a, 's1', 3, [stored('a', 1)]);
    a.clock.advance(JOIN_SNAPSHOT_WAIT_MS * 3);
    expect(a.client.of('wb.snapshot.get')).toHaveLength(0);

    const b = rig();
    joined(b, { version: 3, objectCount: 2 });
    b.clock.advance(JOIN_SNAPSHOT_WAIT_MS - 10);
    snapshot(b, 's1', 3, [stored('a', 1)], {}, 1, 2); // part 1 of 2
    b.clock.advance(20); // the wait ends while the assembly is open: wait again
    expect(b.client.of('wb.snapshot.get')).toHaveLength(0);
    snapshot(b, 's1', 3, [stored('b', 2)], {}, 2, 2);
    expect(ids(b)).toEqual(['a', 'b']);
    b.clock.advance(JOIN_SNAPSHOT_WAIT_MS * 3);
    expect(b.client.of('wb.snapshot.get')).toHaveLength(0);
  });

  it('an empty board needs no snapshot and no timer', () => {
    const r = rig();
    joined(r, { version: 0, objectCount: 0 });
    expect(lastState(r)?.status).toBe('ready');
    expect(r.clock.pending).toBe(0);
  });

  it('applies upserts and removals from the bus in version order and mirrors version and count', () => {
    const r = ready();
    upsert(r, 'n', 4, { type: 'circle' });
    r.emit('wb.object.remove', { objectId: 'a', version: 5 }, BOB);
    expect(ids(r)).toEqual(['b', 'c', 'n']);
    expect(lastState(r)).toEqual({ status: 'ready', version: 5, objectCount: 3, unreadable: 0 });
  });

  it('counts what cannot be shown (sealed without a key, refused by the rules) as unreadable', () => {
    const r = rig();
    joined(r, { version: 5, objectCount: 3 });
    snapshot(r, 's1', 5, [stored('ok', 1), stored('s', 2, { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' })], { objectCount: 3 });
    expect(lastState(r)).toMatchObject({ status: 'ready', objectCount: 2, unreadable: 2 }); // one opaque, one never delivered
  });

  it('a snapshot with the participant pointers off clears the remote pointers', () => {
    const r = ready();
    r.emit('wb.pointer', { x: 1, y: 2, active: true }, BOB);
    expect(r.sync.pointers.getSnapshot()).toHaveLength(1);
    r.emit('room.joined', { roomId: ROOM, wb: meta({ version: 3, objectCount: 1, participantNames: false }) });
    expect(r.sync.pointers.getSnapshot()).toHaveLength(0);
  });
});

describe('snapshot requests: one in flight, spaced, backed off', () => {
  it('a version gap asks once, however many frames follow while it is in flight', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' }); // 4 and 5 missing
    upsert(r, 'y', 7, { type: 'rect' });
    upsert(r, 'z', 8, { type: 'rect' });
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    expect(lastState(r)?.status).toBe('loading');
    expect(ids(r)).toEqual(['a', 'b', 'c']);
    r.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's2', version: 6, parts: 1 });
    snapshot(r, 's2', 6, [stored('a', 1), stored('b', 2), stored('c', 3), stored('x', 6)]);
    expect(ids(r)).toEqual(['a', 'b', 'c', 'x', 'y', 'z']); // the held frames above the snapshot follow it
    expect(lastState(r)).toMatchObject({ status: 'ready', version: 8 });
  });

  it('spaces requests: the hub allows one every 5 s; the first one is immediate, a second gap waits', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    snapshot(r, 's2', 6, [stored('a', 1), stored('x', 6)]);
    r.clock.advance(1000);
    upsert(r, 'y', 9, { type: 'rect' }); // a new gap, 1 s later
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    r.clock.advance(RESYNC_MIN_GAP_MS - 1000 - 1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    r.clock.advance(1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
  });

  it('a request that fails is retried with backoff (1 s, 2 s, 4 s...) and the status says error meanwhile', async () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    const fail = async (): Promise<void> => {
      r.client.requests.at(-1)?.reject(new SignalingRequestError('client.disconnected', 'gone'));
      await tick();
    };
    await fail();
    expect(lastState(r)?.status).toBe('error');
    r.clock.advance(RESYNC_BACKOFF_MS.base - 1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    r.clock.advance(1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
    expect(lastState(r)?.status).toBe('loading');
    await fail();
    r.clock.advance(RESYNC_BACKOFF_MS.base * 2 - 1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
    r.clock.advance(1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(3);
    await fail();
    r.clock.advance(RESYNC_BACKOFF_MS.base * 4);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(4);
    // it finally works: backoff is forgotten
    snapshot(r, 's9', 6, [stored('a', 1), stored('x', 6)]);
    expect(lastState(r)?.status).toBe('ready');
    upsert(r, 'q', 20, { type: 'rect' });
    r.clock.advance(RESYNC_MIN_GAP_MS);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(5);
  });

  it('the backoff has a cap', async () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    for (let i = 0; i < 8; i++) {
      r.client.requests.at(-1)?.reject(new SignalingRequestError('server.busy', 'busy'));
      await tick();
      r.clock.advance(RESYNC_BACKOFF_MS.cap);
    }
    expect(r.client.of('wb.snapshot.get').length).toBe(9); // every wait fitted in `cap`
  });

  it('an assembly that does not finish in time is abandoned and asked for again', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    r.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's2', version: 6, parts: 3 });
    snapshot(r, 's2', 6, [stored('a', 1)], {}, 1, 3); // the other two never come
    expect(r.sync.model.assembling).toBe(true);
    r.clock.advance(SNAPSHOT_TIMEOUT_MS);
    expect(r.sync.model.assembling).toBe(false);
    expect(lastState(r)?.status).toBe('error');
    r.clock.advance(RESYNC_BACKOFF_MS.base);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
  });

  it('a slow snapshot that keeps delivering parts is not abandoned: every part gives the assembly its time again', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    r.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's2', version: 6, parts: 4 });
    for (let part = 1; part <= 3; part++) {
      snapshot(r, 's2', 6, [stored(`o${part}`, part)], {}, part, 4);
      r.clock.advance(SNAPSHOT_TIMEOUT_MS - 1_000); // more than the whole timeout has passed in total by the last one
      expect(r.sync.model.assembling).toBe(true);
    }
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    snapshot(r, 's2', 6, [stored('o4', 4)], {}, 4, 4);
    expect(lastState(r)?.status).toBe('ready');
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    // and silence after a part still ends it
    const q = ready();
    upsert(q, 'x', 6, { type: 'rect' });
    q.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's3', version: 6, parts: 3 });
    snapshot(q, 's3', 6, [stored('a', 1)], {}, 1, 3);
    q.clock.advance(SNAPSHOT_TIMEOUT_MS - 1_000);
    snapshot(q, 's3', 6, [stored('b', 2)], {}, 2, 3);
    q.clock.advance(SNAPSHOT_TIMEOUT_MS);
    expect(q.sync.model.assembling).toBe(false);
  });

  it('a request that is acked but whose parts never come is also retried', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    r.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's2', version: 6, parts: 1 });
    r.clock.advance(SNAPSHOT_TIMEOUT_MS);
    r.clock.advance(RESYNC_BACKOFF_MS.base);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
  });

  it('a part out of order breaks the snapshot and the request is repeated (spaced)', () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    r.client.of('wb.snapshot.get')[0]?.resolve({ snapshotId: 's2', version: 6, parts: 3 });
    snapshot(r, 's2', 6, [stored('a', 1)], {}, 1, 3);
    snapshot(r, 's2', 6, [stored('c', 3)], {}, 3, 3);
    expect(r.sync.model.status).not.toBe('ready');
    r.clock.advance(RESYNC_BACKOFF_MS.base);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
  });

  it('a new join drops a request of the previous session: its failure is not counted, its timers are gone', async () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' });
    const old = r.client.of('wb.snapshot.get')[0];
    joined(r, { version: 6, objectCount: 1 });
    old?.reject(new SignalingRequestError('client.disconnected', 'gone'));
    await tick();
    expect(lastState(r)?.status).toBe('loading'); // not `error`: the old request meant nothing
    r.clock.advance(JOIN_SNAPSHOT_WAIT_MS);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2); // the join's own wait asked for the new board
  });

  it('requestSnapshot asks on demand, with the same spacing', () => {
    const r = ready();
    r.sync.requestSnapshot();
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    snapshot(r, 's5', 3, [stored('a', 1)]);
    r.sync.requestSnapshot();
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    r.clock.advance(RESYNC_MIN_GAP_MS);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(2);
  });
});

describe('local objects', () => {
  const ok = (r: Rig, version: number): void => {
    r.client.requests.at(-1)?.resolve({ version });
  };

  it('prepares the object (types normalised, reserved keys stripped), shows it at once, sends it and settles on the ack', async () => {
    const r = ready();
    const changes: string[] = [];
    r.sync.subscribe((c) => changes.push(`${c.kind}:${'local' in c ? String(c.local) : ''}`));
    const pending = r.sync.upsert('n1', { type: 'Rect', left: 5, version: '5.3.0', wbId: 'x' });
    await tick();
    expect(r.client.requests.at(-1)).toMatchObject({ type: 'wb.object.upsert', payload: { objectId: 'n1', object: { type: 'rect', left: 5 } } });
    expect(r.client.requests.at(-1)?.payload['object']).not.toHaveProperty('version');
    expect(r.sync.entry('n1')?.body).toEqual({ type: 'rect', left: 5 });
    expect(changes).toEqual(['upsert:true']);
    ok(r, 4);
    upsert(r, 'n1', 4, { type: 'rect', left: 5 }, SELF);
    await expect(pending).resolves.toEqual({ ok: true, version: 4 });
    expect(r.sync.model.pendingEdits).toBe(0);
    expect(lastState(r)).toMatchObject({ version: 4, objectCount: 4 });
  });

  it('a refused object is never sent: bad id, rules, locked board, too large', async () => {
    const r = ready();
    expect(await r.sync.upsert('bad id', { type: 'rect' })).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(await r.sync.upsert('x', { type: 'video' })).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(await r.sync.upsert('x', { type: 'image', src: 'http://example.com/a.png' })).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(await r.sync.upsert('x', { type: 'image', src: 'blob:https://example.com/1' })).toEqual({ ok: false, code: 'image_unreadable' });
    const big = { type: 'rect', ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${String(i)}`, 'a'.repeat(9000)])) };
    expect(await r.sync.upsert('x', big)).toEqual({ ok: false, code: 'wb.too_large' });
    r.env.locked_ = true;
    expect(await r.sync.upsert('x', { type: 'rect' })).toEqual({ ok: false, code: 'wb.locked' });
    expect(await r.sync.remove('a')).toEqual({ ok: false, code: 'wb.locked' });
    expect(r.client.requests).toHaveLength(0);
    expect(r.sync.model.pendingEdits).toBe(0);
    r.env.presenter_ = true; // a presenter draws on a locked board
    void r.sync.upsert('x', { type: 'rect' });
    await tick();
    expect(r.client.of('wb.object.upsert')).toHaveLength(1);
  });

  it('a room with #clavis has the smaller budget: an object that fits plain but not sealed is refused before sealing', async () => {
    const png = (chars: number): string => {
      const bytes = new Uint8Array(Math.floor((chars * 3) / 4));
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
    };
    const r = rig();
    joined(r, { version: 0 });
    const obj = { type: 'image', width: 10, height: 10, src: png(450_000) };
    void r.sync.upsert('plain', obj);
    await tick();
    expect(r.client.of('wb.object.upsert')).toHaveLength(1);
    r.env.sealed_ = true;
    expect(await r.sync.upsert('sealed', obj)).toEqual({ ok: false, code: 'wb.too_large' });
    expect(r.client.of('wb.object.upsert')).toHaveLength(1);
  });

  it('reduces an image through the injected function before the upsert and reads blob: images with the injected reader', async () => {
    const png = (chars: number): string => {
      const bytes = new Uint8Array(Math.floor((chars * 3) / 4));
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
    };
    const r = rig({
      blobToDataUrl: () => Promise.resolve(png(700_000)),
      reduceImage: (req) => Promise.resolve({ src: png(Math.floor(req.maxChars / 2)), width: 100, height: 100 }),
    });
    joined(r, { version: 0 });
    void r.sync.upsert('img', { type: 'Image', width: 400, height: 400, src: 'blob:https://example.com/1' });
    await tick();
    const sent = r.client.of('wb.object.upsert')[0]?.payload['object'] as { src: string; width: number } | undefined;
    expect(sent?.src.startsWith('data:image/png')).toBe(true);
    expect(sent?.width).toBe(100);
    expect(JSON.stringify(sent).length).toBeLessThan(524_288);
  });

  it('an object that was being prepared when the room changed is not staged on the new board', async () => {
    let finish: (src: string | null) => void = () => undefined;
    const r = rig({ blobToDataUrl: () => new Promise((resolve) => { finish = resolve; }) });
    joined(r, { version: 0 });
    const p = r.sync.upsert('img', { type: 'Image', src: 'blob:https://example.com/1' });
    await tick();
    joined(r, { version: 0 }, 'room-2'); // a breakout move
    finish('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
    expect(await p).toEqual({ ok: false, code: 'client.disconnected' });
    expect(ids(r)).toEqual([]);
    expect(r.client.of('wb.object.upsert')).toHaveLength(0);
  });

  it.each<[ErrorCode, string]>([
    ['wb.locked', 'locked meanwhile'],
    ['wb.too_large', 'the hub says too large'],
    ['wb.object_limit', 'quota'],
    ['client.disconnected', 'the session did not resume'],
    ['client.timeout', 'no answer'],
  ])('a refusal by the hub (%s) puts the confirmed state back and is reported', async (code) => {
    const r = ready();
    const p = r.sync.upsert('a', { type: 'rect', left: 99 });
    await tick();
    expect(r.sync.entry('a')?.body).toEqual({ type: 'rect', left: 99 });
    r.client.requests.at(-1)?.reject(new SignalingRequestError(code, 'x'));
    expect(await p).toEqual({ ok: false, code });
    expect(r.sync.entry('a')?.body).toEqual({ type: 'rect', left: 1 });
    expect(r.sync.model.pendingEdits).toBe(0);
  });

  it('a client-side rate refusal carries the delay', async () => {
    const r = ready();
    const p = r.sync.upsert('a', { type: 'rect' });
    await tick();
    r.client.requests.at(-1)?.reject(new SignalingRequestError('rate.limited', 'slow down', { code: 'rate.limited', message: 'x', retryAfterMs: 250 }));
    expect(await p).toEqual({ ok: false, code: 'rate.limited', retryAfterMs: 250 });
  });

  it('removes: shown at once, settled by the ack; an object that is already gone is what was asked for', async () => {
    const r = ready();
    const p = r.sync.remove('a');
    await tick();
    expect(r.sync.entry('a')).toBeUndefined();
    expect(r.client.requests.at(-1)).toMatchObject({ type: 'wb.object.remove', payload: { objectId: 'a' } });
    ok(r, 4);
    expect(await p).toEqual({ ok: true, version: 4 });
    r.emit('wb.object.remove', { objectId: 'a', version: 4 }, SELF);
    expect(ids(r)).toEqual(['b', 'c']);

    const q = r.sync.remove('b');
    await tick();
    r.client.requests.at(-1)?.reject(new SignalingRequestError('wb.not_found', 'gone'));
    expect(await q).toMatchObject({ ok: true });
    expect(r.sync.model.pendingEdits).toBe(0);
  });

  it('the answer to an upsert may come before its push and the object does not flash', async () => {
    const r = ready();
    const seen: string[] = [];
    const p = r.sync.upsert('a', { type: 'rect', left: 7 });
    await tick();
    r.sync.subscribe((c) => seen.push(c.kind));
    ok(r, 4);
    await p;
    expect(r.sync.model.pendingEdits).toBe(1);
    expect(r.sync.entry('a')?.body).toEqual({ type: 'rect', left: 7 });
    upsert(r, 'a', 4, { type: 'rect', left: 7 }, SELF);
    expect(r.sync.model.pendingEdits).toBe(0);
    expect(seen).toEqual([]);
  });

  it('beginEdit/endEdit hold the object against remote changes', () => {
    const r = ready();
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(c.kind));
    r.sync.beginEdit('a');
    upsert(r, 'a', 4, { type: 'circle' });
    expect(seen).toEqual([]);
    r.sync.endEdit('a', false);
    expect(seen).toEqual(['upsert']);
  });

  it('newObjectId follows the objectId grammar and does not repeat', () => {
    const a = newObjectId();
    expect(a).toMatch(/^[A-Za-z0-9:_.-]{1,200}$/);
    expect(newObjectId()).not.toBe(a);
  });
});

describe('operations on one object go out in the order they were called', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  /** A blob reader that finishes when the test says so. */
  function slowBlobs() {
    const readers: ((src: string | null) => void)[] = [];
    return {
      readers,
      images: { blobToDataUrl: () => new Promise<string | null>((resolve) => readers.push(resolve)) },
    };
  }
  const wire = (r: Rig): string[] => r.client.requests.map((q) => `${q.type}:${String(q.payload['objectId'])}${q.type === 'wb.object.upsert' ? ':' + String((q.payload['object'] as { left?: number }).left) : ''}`);

  it('an upsert that waits for its blob is followed by the remove that came after it, not preceded by it (the object does not come back)', async () => {
    const blobs = slowBlobs();
    const r = rig(blobs.images);
    joined(r, { version: 0 });
    const up = r.sync.upsert('img1', { type: 'Image', left: 1, src: 'blob:https://example.com/1' });
    const rm = r.sync.remove('img1');
    await tick();
    expect(r.client.requests).toHaveLength(0); // the remove waits behind the preparation of the upsert
    blobs.readers[0]?.(PNG);
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:img1:1', 'wb.object.remove:img1']);
    r.client.requests[0]?.resolve({ version: 1 });
    r.client.requests[1]?.resolve({ version: 2 });
    expect(await up).toMatchObject({ ok: true });
    expect(await rm).toMatchObject({ ok: true });
    r.emit('wb.object.upsert', { objectId: 'img1', version: 1, authorId: SELF, authorName: 'me', object: { type: 'image', left: 1, src: PNG } }, SELF);
    r.emit('wb.object.remove', { objectId: 'img1', version: 2 }, SELF);
    expect(r.sync.model.has('img1')).toBe(false);
  });

  it('two upserts of one object are sent in call order even when the first takes longer to prepare (the new position wins)', async () => {
    const blobs = slowBlobs();
    const r = rig(blobs.images);
    joined(r, { version: 0 });
    void r.sync.upsert('img1', { type: 'Image', left: 1, src: 'blob:https://example.com/1' });
    void r.sync.upsert('img1', { type: 'Image', left: 2, src: 'blob:https://example.com/2' });
    await tick();
    expect(blobs.readers).toHaveLength(1); // the second does not even start before the first is sent
    blobs.readers[0]?.(PNG);
    await tick();
    expect(blobs.readers).toHaveLength(2);
    expect(wire(r)).toEqual(['wb.object.upsert:img1:1']);
    blobs.readers[1]?.(PNG);
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:img1:1', 'wb.object.upsert:img1:2']);
    expect(r.sync.entry('img1')?.body).toMatchObject({ left: 2 });
  });

  it('the queue waits for the sending, not for the answer; other objects never wait', async () => {
    const blobs = slowBlobs();
    const r = rig(blobs.images);
    joined(r, { version: 0 });
    void r.sync.upsert('slow', { type: 'Image', left: 1, src: 'blob:https://example.com/1' });
    void r.sync.upsert('fast', { type: 'rect', left: 5 });
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:fast:5']);
    void r.sync.upsert('fast', { type: 'rect', left: 6 }); // the first one has not been answered: this one still goes
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:fast:5', 'wb.object.upsert:fast:6']);
  });

  it('a refused operation does not hold up the next one on the same object', async () => {
    const r = rig();
    joined(r, { version: 0 });
    const first = r.sync.upsert('a', { type: 'video' }); // refused by the rules
    void r.sync.upsert('a', { type: 'rect', left: 3 });
    expect(await first).toMatchObject({ ok: false });
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:a:3']);
  });

  it('dispose and a change of room void what waits in the queue; a resume of the same room does not', async () => {
    const blobs = slowBlobs();
    const r = rig(blobs.images);
    joined(r, { version: 0 });
    const resumed = r.sync.upsert('a', { type: 'Image', left: 1, src: 'blob:https://example.com/1' });
    await tick();
    joined(r, { version: 0 }); // the same room again: the session resumed
    blobs.readers[0]?.(PNG);
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert:a:1']);
    void resumed;

    const moved = r.sync.upsert('b', { type: 'Image', left: 1, src: 'blob:https://example.com/2' });
    const queued = r.sync.remove('b');
    await tick();
    joined(r, { version: 0 }, 'room-2'); // another board
    blobs.readers[1]?.(PNG);
    expect(await moved).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await queued).toEqual({ ok: false, code: 'client.disconnected' });
    expect(wire(r)).toEqual(['wb.object.upsert:a:1']);

    const last = r.sync.upsert('c', { type: 'Image', left: 1, src: 'blob:https://example.com/3' });
    const behind = r.sync.remove('c');
    await tick();
    r.sync.dispose();
    blobs.readers[2]?.(PNG);
    expect(await last).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await behind).toEqual({ ok: false, code: 'client.disconnected' });
    expect(wire(r)).toEqual(['wb.object.upsert:a:1']);
  });
});

describe('the queue of an object cannot get stuck', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  const wire = (r: Rig): string[] => r.client.requests.map((q) => q.type);

  it('a preparation that never ends fails after the time limit and the operations behind it go on', async () => {
    const r = rig({ blobToDataUrl: () => new Promise<string | null>(() => undefined) });
    joined(r, { version: 0 });
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(c.kind));
    const stuck = r.sync.upsert('a', { type: 'Image', src: 'blob:https://example.com/1' });
    const behind = r.sync.remove('a');
    await tick();
    r.clock.advance(PREPARE_TIMEOUT_MS - 1);
    await tick();
    expect(wire(r)).toEqual([]);
    r.clock.advance(1);
    expect(await stuck).toEqual({ ok: false, code: 'image_unreadable' });
    await tick();
    expect(wire(r)).toEqual(['wb.object.remove']);
    expect(seen).toContain('remove'); // the canvas is told what the board has
    r.client.requests[0]?.resolve({ version: 1 });
    expect(await behind).toMatchObject({ ok: true });
    expect(r.clock.pending).toBe(0);
  });

  it('nothing stays referenced by a finished preparation: the count of those under way goes back to zero, however many there were', async () => {
    const r = rig({ blobToDataUrl: () => Promise.resolve(PNG) });
    joined(r, { version: 0 });
    for (let i = 0; i < 50; i++) {
      void r.sync.upsert('a', { type: 'Image', left: i, src: 'blob:https://example.com/1' });
      await tick();
    }
    expect(r.client.of('wb.object.upsert')).toHaveLength(50);
    expect(r.sync.pendingPreparations).toBe(0);
    expect(r.clock.pending).toBe(0);
  });

  it('a preparation under way is counted, a timed-out one leaves the count, and dispose stops the rest', async () => {
    const r = rig({ blobToDataUrl: () => new Promise<string | null>(() => undefined) });
    joined(r, { version: 0 });
    void r.sync.upsert('a', { type: 'Image', src: 'blob:https://example.com/1' });
    void r.sync.upsert('b', { type: 'Image', src: 'blob:https://example.com/2' });
    await tick();
    expect(r.sync.pendingPreparations).toBe(2);
    r.clock.advance(PREPARE_TIMEOUT_MS);
    await tick();
    expect(r.sync.pendingPreparations).toBe(0);
    const stuck = r.sync.upsert('c', { type: 'Image', src: 'blob:https://example.com/3' });
    await tick();
    expect(r.sync.pendingPreparations).toBe(1);
    r.sync.dispose();
    expect(await stuck).toEqual({ ok: false, code: 'client.disconnected' });
    expect(r.sync.pendingPreparations).toBe(0);
  });

  it('a preparation that ends in time leaves no timer behind', async () => {
    const r = rig({ blobToDataUrl: () => Promise.resolve(PNG) });
    joined(r, { version: 0 });
    void r.sync.upsert('a', { type: 'Image', src: 'blob:https://example.com/1' });
    await tick();
    expect(wire(r)).toEqual(['wb.object.upsert']);
    expect(r.clock.pending).toBe(0);
  });

  it('dispose answers what waits, in the queue and in a preparation, and leaves no timer', async () => {
    const r = rig({ blobToDataUrl: () => new Promise<string | null>(() => undefined) });
    joined(r, { version: 0 });
    const preparing = r.sync.upsert('a', { type: 'Image', src: 'blob:https://example.com/1' });
    const queued = r.sync.remove('a');
    const queuedToo = r.sync.upsert('a', { type: 'rect' });
    await tick();
    r.sync.dispose();
    expect(await preparing).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await queued).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await queuedToo).toEqual({ ok: false, code: 'client.disconnected' });
    expect(wire(r)).toEqual([]);
    expect(r.clock.pending).toBe(0);
  });

  it.each([
    ['throws at once', () => { throw new Error('boom'); }],
    ['rejects', () => Promise.reject(new Error('revoked'))],
  ])('a blob reader that %s is a result, with the canvas realigned, and the queue goes on', async (_name, reader) => {
    const r = rig({ blobToDataUrl: reader });
    joined(r, { version: 0 });
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(c.kind));
    const res = r.sync.upsert('a', { type: 'Image', src: 'blob:https://example.com/1' });
    const next = r.sync.upsert('a', { type: 'rect', left: 4 });
    expect(await res).toEqual({ ok: false, code: 'image_unreadable' });
    await tick();
    expect(seen).toEqual(['remove', 'upsert']); // the refusal announced (nothing on the board), then the next edit shown
    expect(wire(r)).toEqual(['wb.object.upsert']);
    void next;
  });

  it.each([
    ['throws at once', () => { throw new Error('canvas lost'); }],
    ['rejects', () => Promise.reject(new Error('canvas lost'))],
  ])('an image reducer that %s is a result, not an exception', async (_name, reducer) => {
    const bytes = new Uint8Array(400_000);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const big = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
    const r = rig({ reduceImage: reducer });
    joined(r, { version: 0 });
    r.env.sealed_ = true; // the sealed budget is smaller: the image has to be reduced
    expect(await r.sync.upsert('a', { type: 'image', src: big })).toEqual({ ok: false, code: 'wb.too_large' });
  });

  it('an exception of the operation itself (anything unforeseen) is a result: internal, announced, and the queue goes on', async () => {
    const r = rig();
    joined(r, { version: 0 });
    let calls = 0;
    r.env.locked = () => {
      if (calls++ === 0) throw new Error('store exploded'); // the first operation only
      return r.env.locked_;
    };
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(c.kind));
    const first = r.sync.upsert('a', { type: 'rect' });
    const second = r.sync.upsert('a', { type: 'rect', left: 2 });
    expect(await first).toEqual({ ok: false, code: 'internal' });
    await tick();
    expect(seen).toEqual(['remove', 'upsert']); // the refusal announced, then the second one shown
    expect(wire(r)).toEqual(['wb.object.upsert']);
    void second;
  });
});

describe('a refusal before the model was touched leaves the canvas able to follow the hub', () => {
  it('an edit refused after endEdit(commit) announces what the hub has, including the change that was held during the drag', async () => {
    const r = ready();
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(`${c.kind}:${'id' in c ? c.id : ''}:${'entry' in c ? JSON.stringify(c.entry.body) : ''}:${'local' in c ? String(c.local) : ''}`));
    r.sync.beginEdit('a');
    upsert(r, 'a', 4, { type: 'circle' }); // a presenter changed it meanwhile (held: not announced)
    expect(seen).toEqual([]);
    r.sync.endEdit('a', true);
    r.env.locked_ = true; // ... and locked the board
    const res = await r.sync.upsert('a', { type: 'rect', left: 77 });
    expect(res).toEqual({ ok: false, code: 'wb.locked' });
    expect(seen).toEqual(['upsert:a:{"type":"circle"}:false']);
    expect(r.sync.entry('a')?.body).toEqual({ type: 'circle' });
  });

  it('every refusal before staging announces: rules, size, unreadable image; a removed object is announced as removed', async () => {
    const r = ready();
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(`${c.kind}:${'id' in c ? c.id : ''}`));
    expect(await r.sync.upsert('a', { type: 'video' })).toMatchObject({ ok: false, code: 'protocol.invalid_payload' });
    expect(await r.sync.upsert('a', { type: 'image', src: 'blob:https://example.com/x' })).toMatchObject({ ok: false, code: 'image_unreadable' });
    r.env.locked_ = true;
    expect(await r.sync.remove('b')).toMatchObject({ ok: false, code: 'wb.locked' });
    expect(seen).toEqual(['upsert:a', 'upsert:a', 'upsert:b']);
    upsert(r, 'ghost', 4, { type: 'rect' });
    r.emit('wb.object.remove', { objectId: 'ghost', version: 5 }, BOB);
    seen.length = 0;
    expect(await r.sync.upsert('ghost', { type: 'video' })).toMatchObject({ ok: false });
    expect(seen).toEqual(['remove:ghost']);
  });

  it('a malformed id is refused without touching anything', async () => {
    const r = ready();
    const seen: string[] = [];
    r.sync.subscribe((c) => seen.push(c.kind));
    expect(await r.sync.upsert('bad id', { type: 'rect' })).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(seen).toEqual([]);
  });
});

describe('the end of the session empties the board without a room.exit', () => {
  it.each([
    ['session.kicked', { kind: 'kick', banned: false }],
    ['session.kicked', { kind: 'ban', banned: true }],
    ['signaling.state', { state: 'closed' }],
  ])('%s %j', (type, payload) => {
    const r = ready();
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    expect(r.sync.model.size).toBe(3);
    r.bus.emit(type as never, payload as never);
    expect(r.sync.model.size).toBe(0);
    expect(r.sync.model.status).toBe('idle');
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    expect(r.bus.listenerCount()).toBe(0);
    expect(r.clock.pending).toBe(0);
  });

  it('a signaling state that is not final changes nothing', () => {
    const r = ready();
    for (const state of ['open', 'reconnecting', 'connecting']) r.bus.emit('signaling.state' as never, { state } as never);
    expect(r.sync.model.size).toBe(3);
    expect(r.bus.listenerCount('signaling.state')).toBe(1);
  });
});

describe('a snapshot that stops coming in is not awaited for ever', () => {
  it('the snapshot of a join: parts that never complete are abandoned after the assembly time and the board is asked for', () => {
    const r = rig();
    joined(r, { version: 3, objectCount: 2 });
    snapshot(r, 's1', 3, [stored('a', 1)], {}, 1, 2); // part 2 never comes
    r.clock.advance(JOIN_SNAPSHOT_WAIT_MS); // the wait ends with the assembly open: it gets one more assembly time
    expect(r.sync.model.assembling).toBe(true);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(0);
    r.clock.advance(SNAPSHOT_TIMEOUT_MS - 1);
    expect(r.sync.model.assembling).toBe(true);
    r.clock.advance(1);
    expect(r.sync.model.assembling).toBe(false);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    expect(r.clock.pending).toBeGreaterThan(0); // the request has its own watchdog
  });

  it('one nobody asked for (the undo of a clear) has the same limit; the old board stays shown while the new one is requested', () => {
    const r = ready();
    snapshot(r, 's9', 4, [stored('a', 1)], {}, 1, 2);
    expect(r.sync.model.assembling).toBe(true);
    r.clock.advance(SNAPSHOT_TIMEOUT_MS);
    expect(r.sync.model.assembling).toBe(false);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    expect(ids(r)).toEqual(['a', 'b', 'c']); // the old board is still there
    expect(lastState(r)?.status).toBe('loading'); // the request is in flight
  });

  it('a snapshot that completes in time is left alone', () => {
    const r = rig();
    joined(r, { version: 3, objectCount: 2 });
    snapshot(r, 's1', 3, [stored('a', 1)], {}, 1, 2);
    r.clock.advance(JOIN_SNAPSHOT_WAIT_MS);
    snapshot(r, 's1', 3, [stored('b', 2)], {}, 2, 2);
    r.clock.advance(SNAPSHOT_TIMEOUT_MS * 3);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(0);
    expect(ids(r)).toEqual(['a', 'b']);
  });
});

describe('presenter actions', () => {
  it('only a presenter sends them, and only the members of the action', async () => {
    const r = ready();
    expect(await r.sync.action({ action: 'lock' })).toEqual({ ok: false, code: 'auth.forbidden' });
    expect(r.client.requests).toHaveLength(0);
    r.env.presenter_ = true;
    const p = r.sync.action({ action: 'bgcolor', color: '#112233', version: 99 });
    expect(r.client.requests.at(-1)).toMatchObject({ type: 'wb.action', payload: { action: 'bgcolor', color: '#112233' } });
    expect(r.client.requests.at(-1)?.payload).not.toHaveProperty('version'); // server-set
    r.client.requests.at(-1)?.resolve({ version: 4 });
    expect(await p).toEqual({ ok: true, version: 4 });
    const q = r.sync.action({ action: 'participant_names', enabled: false });
    expect(r.client.requests.at(-1)?.payload).toEqual({ action: 'participant_names', enabled: false });
    r.client.requests.at(-1)?.reject(new SignalingRequestError('auth.forbidden', 'no'));
    expect(await q).toEqual({ ok: false, code: 'auth.forbidden' });
  });

  it('the frames of the hub drive the model: bgcolor and clear carry versions, undo announces a restore', () => {
    const r = ready();
    r.emit('wb.action', { action: 'bgcolor', color: '#00ff00', version: 4 }, BOB);
    r.emit('wb.action', { action: 'clear', version: 5 }, BOB);
    expect(ids(r)).toEqual([]);
    expect(r.sync.model.version).toBe(5);
    expect(r.sync.model.background).toBe('#00ff00');
    r.emit('wb.action', { action: 'lock' }, BOB); // no version, no effect on the objects
    expect(r.sync.model.version).toBe(5);
  });
});

describe('pointers', () => {
  it('leaves at most 20 per second: the first at once, the rest as ONE trailing update with the last position', () => {
    const r = ready();
    r.sync.pointer(1, 1, true);
    expect(r.client.sent).toEqual([{ type: 'wb.pointer', payload: { x: 1, y: 1, active: true } }]);
    r.clock.advance(10);
    r.sync.pointer(2, 2, true);
    r.clock.advance(10);
    r.sync.pointer(3, 3, true);
    expect(r.client.sent).toHaveLength(1);
    r.clock.advance(POINTER_MIN_GAP_MS - 20);
    expect(r.client.sent).toHaveLength(2);
    expect(r.client.sent[1]?.payload).toEqual({ x: 3, y: 3, active: true });
    r.clock.advance(POINTER_MIN_GAP_MS * 4);
    expect(r.client.sent).toHaveLength(2); // nothing pending: no timer left, no resend
    expect(r.clock.pending).toBe(0);
  });

  it('a second of 5 ms mouse moves sends at most 21 messages (20/s plus the first)', () => {
    const r = ready();
    for (let i = 0; i < 200; i++) {
      r.sync.pointer(i, i, true);
      r.clock.advance(5);
    }
    r.clock.advance(POINTER_MIN_GAP_MS);
    expect(r.client.sent.length).toBeGreaterThanOrEqual(19);
    expect(r.client.sent.length).toBeLessThanOrEqual(21);
    expect(r.client.sent.at(-1)?.payload).toEqual({ x: 199, y: 199, active: true }); // the last position got through
  });

  it('hiding the pointer is immediate, cancels a pending move and is not repeated', () => {
    const r = ready();
    r.sync.pointer(1, 1, true);
    r.clock.advance(10);
    r.sync.pointer(2, 2, true); // pending
    r.sync.pointer(2, 2, false);
    expect(r.client.sent.map((s) => s.payload['active'])).toEqual([true, false]);
    r.clock.advance(1000);
    expect(r.client.sent).toHaveLength(2); // the pending move did not come back after the hide
    r.sync.pointer(2, 2, false);
    expect(r.client.sent).toHaveLength(2);
    r.sync.pointer(2, 2, true); // shows again at once: nothing was sent for a while
    expect(r.client.sent).toHaveLength(3);
  });

  it('an identical position is not sent twice', () => {
    const r = ready();
    r.sync.pointer(5, 5, true);
    r.clock.advance(POINTER_MIN_GAP_MS);
    r.sync.pointer(5, 5, true);
    expect(r.client.sent).toHaveLength(1);
  });

  it('is not sent when the hub would refuse it: names off, board locked for us', () => {
    const r = ready();
    r.env.names_ = false;
    r.sync.pointer(1, 1, true);
    expect(r.client.sent).toHaveLength(0);
    r.env.names_ = true;
    r.env.locked_ = true;
    r.sync.pointer(1, 1, true);
    expect(r.client.sent).toHaveLength(0);
    r.env.presenter_ = true;
    r.sync.pointer(1, 1, true);
    expect(r.client.sent).toHaveLength(1);
  });

  it('turning the names off cancels a pending move', () => {
    const r = ready();
    r.sync.pointer(1, 1, true);
    r.clock.advance(10);
    r.sync.pointer(2, 2, true);
    r.env.names_ = false;
    r.sync.pointer(3, 3, true);
    r.clock.advance(1000);
    expect(r.client.sent).toHaveLength(1);
  });

  it('clamps the coordinates to what the hub accepts and drops non-finite ones', () => {
    const r = ready();
    r.sync.pointer(1e9, -1e9, true);
    expect(r.client.sent[0]?.payload).toEqual({ x: WbCoordinateMax, y: -WbCoordinateMax, active: true });
    r.clock.advance(POINTER_MIN_GAP_MS);
    r.sync.pointer(Number.NaN, 1, true);
    r.sync.pointer(1, Number.POSITIVE_INFINITY, true);
    expect(r.client.sent).toHaveLength(1);
  });

  it('shows the pointers of the others with the name resolved here; the identity is the envelope, never the payload', () => {
    const r = ready();
    r.emit('wb.pointer', { x: 10, y: 20, active: true, peerId: CAL, senderId: CAL, name: 'Mallory' }, BOB);
    expect(r.sync.pointers.getSnapshot()).toEqual([{ peerId: BOB, name: 'Bob', x: 10, y: 20 }]);
    r.emit('wb.pointer', { x: 11, y: 21, active: true }, CAL);
    expect(r.sync.pointers.getSnapshot().map((p) => [p.peerId, p.name])).toEqual([[BOB, 'Bob'], [CAL, 'Cal']]);
  });

  it('ignores our own, those without a sender, and any while the names are off', () => {
    const r = ready();
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, SELF);
    r.emit('wb.pointer', { x: 1, y: 1, active: true });
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    r.env.names_ = false;
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
  });

  it('active:false hides it; the snapshot keeps its identity while nothing changes and notifies on change only', () => {
    const r = ready();
    let calls = 0;
    r.sync.pointers.subscribe(() => {
      calls++;
    });
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    const a = r.sync.pointers.getSnapshot();
    expect(r.sync.pointers.getSnapshot()).toBe(a);
    r.emit('wb.pointer', { x: 1, y: 1, active: false }, BOB);
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    r.emit('wb.pointer', { x: 1, y: 1, active: false }, BOB); // nothing to hide
    expect(calls).toBe(2);
  });

  it('a pointer that stops moving expires; a moving one is renewed; ONE timer at a time', () => {
    const r = ready();
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    r.clock.advance(POINTER_TTL_MS - 100);
    r.emit('wb.pointer', { x: 2, y: 2, active: true }, CAL);
    r.emit('wb.pointer', { x: 3, y: 3, active: true }, BOB); // renewed
    expect(r.clock.pending).toBe(1);
    r.clock.advance(POINTER_TTL_MS - 1);
    expect(r.sync.pointers.getSnapshot().map((p) => p.peerId)).toEqual([BOB, CAL]);
    r.clock.advance(1);
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    expect(r.clock.pending).toBe(0);
  });

  it('goes with the peer, with the names toggle and with a new join', () => {
    const r = ready();
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, CAL);
    r.emit('room.peer.left', { peerId: BOB, reason: 'left' });
    expect(r.sync.pointers.getSnapshot().map((p) => p.peerId)).toEqual([CAL]);
    r.emit('wb.action', { action: 'participant_names', enabled: false }, BOB);
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, CAL);
    r.emit('room.joined', { roomId: ROOM, wb: meta({ version: 3, objectCount: 3 }) });
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
  });
});

describe('lifecycle', () => {
  it('room.exit disposes: listeners, timers, the model; commands are refused; nothing more is sent or mirrored', async () => {
    const r = ready();
    upsert(r, 'x', 6, { type: 'rect' }); // a request in flight and its timers
    r.emit('wb.pointer', { x: 1, y: 1, active: true }, BOB);
    r.sync.pointer(1, 1, true);
    r.clock.advance(10);
    r.sync.pointer(2, 2, true);
    const before = r.states.length;
    r.emit('room.exit', { reason: 'user' });
    expect(r.bus.listenerCount()).toBe(0);
    expect(r.clock.pending).toBe(0);
    expect(r.sync.model.status).toBe('idle');
    expect(r.sync.pointers.getSnapshot()).toEqual([]);
    expect(await r.sync.upsert('a', { type: 'rect' })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await r.sync.remove('a')).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await r.sync.action({ action: 'lock' })).toEqual({ ok: false, code: 'client.disconnected' });
    r.sync.pointer(3, 3, true);
    r.sync.requestSnapshot();
    expect(r.client.sent).toHaveLength(1);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    r.client.requests[0]?.reject(new SignalingRequestError('client.disconnected', 'gone')); // the request in flight dies quietly
    await tick();
    r.clock.advance(60_000);
    expect(r.client.of('wb.snapshot.get')).toHaveLength(1);
    expect(r.states.length).toBe(before);
  });

  it('dispose is idempotent and also drops what was typed while an upsert was being prepared', async () => {
    const r = ready();
    const p = r.sync.upsert('a', { type: 'rect' });
    r.sync.dispose();
    r.sync.dispose();
    expect(await p).toEqual({ ok: false, code: 'client.disconnected' });
    expect(r.client.of('wb.object.upsert')).toHaveLength(0);
  });

  it('a room change (breakout) clears the board and starts again from the new room', () => {
    const r = ready();
    r.emit('room.joined', { roomId: 'room-1~b2-0123456789ab', wb: meta({ version: 0, objectCount: 0 }) });
    expect(ids(r)).toEqual([]);
    expect(lastState(r)).toEqual({ status: 'ready', version: 0, objectCount: 0, unreadable: 0 });
    upsert(r, 'q', 1, { type: 'rect' });
    expect(ids(r)).toEqual(['q']);
  });

  it('a join republishes the state even when it looks the same: the store may have been reset by the room change just before', () => {
    const r = rig();
    joined(r, { version: 0 });
    const n = r.states.length;
    expect(lastState(r)).toEqual({ status: 'ready', version: 0, objectCount: 0, unreadable: 0 });
    joined(r, { version: 0 }); // the same room again (a resume)
    expect(r.states.length).toBe(n + 1);
    expect(lastState(r)).toEqual({ status: 'ready', version: 0, objectCount: 0, unreadable: 0 });
  });

  it('does not republish an unchanged state', () => {
    const r = ready();
    const n = r.states.length;
    r.emit('wb.action', { action: 'lock' }, BOB);
    r.emit('wb.action', { action: 'open' }, BOB);
    expect(r.states.length).toBe(n);
  });
});

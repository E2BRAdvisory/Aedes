import { describe, expect, it } from 'vitest';

import type { WbMeta, WbObjectRemoved, WbObjectUpserted, WbSnapshot } from '../../signaling/protocol.gen';
import { HELD_BYTES_MAX, HELD_FRAMES_MAX, SNAPSHOT_PARTS_MAX, WhiteboardModel, type ResyncReason, type WbChange } from './model';
import type { WbBody } from './sanitize';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const CAL = '0190a5c2-7e00-7000-8000-00000000f003';
const ROOM = 'room-1';

const meta = (o: Partial<WbMeta> = {}): WbMeta => ({ version: 0, objectCount: 0, locked: false, participantNames: false, open: false, ...o });
const rect = (n: number): WbBody => ({ type: 'rect', left: n });
const sealed = { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' };

const stored = (id: string, version: number, object: unknown = { type: 'rect', left: version }, author = BOB): WbSnapshot['objects'][number] => ({
  objectId: id,
  object: object as WbSnapshot['objects'][number]['object'],
  version,
  authorId: author,
  authorName: 'Bob',
});
const part = (snapshotId: string, version: number, n: number, parts: number, objects: WbSnapshot['objects'], m?: WbMeta): WbSnapshot => ({
  snapshotId,
  version,
  part: n,
  parts,
  objects,
  ...(m ? { meta: m } : {}),
});
const up = (id: string, version: number, object: unknown, sender = BOB, author = sender): { senderId: string; payload: WbObjectUpserted } => ({
  senderId: sender,
  payload: { objectId: id, version, authorId: author, authorName: 'x', object: object as WbObjectUpserted['object'] },
});
const rm = (id: string, version: number, sender = BOB): { senderId: string; payload: WbObjectRemoved } => ({ senderId: sender, payload: { objectId: id, version } });

function setup(selfId: string | null = SELF) {
  const resyncs: ResyncReason[] = [];
  const applied: { version: number; meta: WbMeta | undefined }[] = [];
  const log = { abandoned: 0, states: 0 };
  const changes: WbChange[] = [];
  const model = new WhiteboardModel(
    {
      resync: (r) => resyncs.push(r),
      state: () => {
        log.states++;
      },
      snapshotApplied: (i) => applied.push(i),
      snapshotAbandoned: () => {
        log.abandoned++;
      },
    },
    { selfId: () => selfId },
  );
  model.subscribe((c) => changes.push(c));
  const ids = (): string[] => model.ordered().map(([id]) => id);
  return { model, resyncs, applied, log, changes, ids };
}

/** A model that has joined a board with the given objects (version = last version). */
function loaded(objs: [string, number][] = [['a', 1], ['b', 2], ['c', 3]]) {
  const t = setup();
  const version = objs.reduce((v, [, n]) => Math.max(v, n), 0);
  t.model.join(ROOM, meta({ version, objectCount: objs.length }));
  t.model.applySnapshotPart(part('s0', version, 1, 1, objs.map(([id, v]) => stored(id, v)), meta({ version, objectCount: objs.length })));
  t.changes.length = 0;
  t.resyncs.length = 0;
  return t;
}

describe('join and snapshot (atomic, in parts)', () => {
  it('an empty board is ready at once at the version of the join', () => {
    const t = setup();
    expect(t.model.status).toBe('idle');
    t.model.join(ROOM, meta({ version: 7 }));
    expect(t.model.status).toBe('ready');
    expect(t.model.version).toBe(7);
    t.model.applyUpsert(up('a', 8, rect(1)));
    expect(t.ids()).toEqual(['a']);
    expect(t.model.version).toBe(8);
  });

  it('a board with objects is awaited: loading, and nothing changes until the LAST part is in', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 5, objectCount: 3, bgColor: '#112233' }));
    expect(t.model.status).toBe('loading');
    expect(t.model.background).toBe('#112233');
    t.model.applySnapshotPart(part('s1', 5, 1, 2, [stored('a', 1), stored('b', 2)], meta({ version: 5, objectCount: 3, bgColor: '#112233', locked: true })));
    expect(t.model.assembling).toBe(true);
    expect(t.ids()).toEqual([]);
    expect(t.changes).toEqual([]);
    expect(t.model.status).toBe('loading');
    t.model.applySnapshotPart(part('s1', 5, 2, 2, [stored('c', 5)]));
    expect(t.ids()).toEqual(['a', 'b', 'c']);
    expect(t.model.status).toBe('ready');
    expect(t.model.version).toBe(5);
    expect(t.model.assembling).toBe(false);
    expect(t.changes).toEqual([{ kind: 'snapshot', upserted: ['a', 'b', 'c'], removed: [], reordered: false }]);
    expect(t.applied).toHaveLength(1);
    expect(t.applied[0]?.meta?.locked).toBe(true);
  });

  it('the position in the snapshot is the paint order; an object keeps the hub version, the author and its body', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 9, objectCount: 2 }));
    t.model.applySnapshotPart(part('s1', 9, 1, 1, [stored('top', 9, { type: 'circle' }, CAL), stored('bottom', 4, { type: 'Rect' })], meta({ version: 9, objectCount: 2 })));
    expect(t.model.ordered().map(([id, e]) => [id, e.z, e.version, e.authorId])).toEqual([
      ['top', 1, 9, CAL],
      ['bottom', 2, 4, BOB],
    ]);
    expect(t.model.get('bottom')?.body).toEqual({ type: 'rect' }); // admitted through the sanitiser (types normalised)
  });

  it('a part that arrives out of order breaks the assembly: nothing is applied, a new snapshot is asked for', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 3, objectCount: 3 }));
    t.model.applySnapshotPart(part('s1', 3, 1, 3, [stored('a', 1)], meta({ version: 3, objectCount: 3 })));
    t.model.applySnapshotPart(part('s1', 3, 3, 3, [stored('c', 3)]));
    expect(t.resyncs).toEqual(['order']);
    expect(t.log.abandoned).toBe(1);
    expect(t.model.assembling).toBe(false);
    expect(t.ids()).toEqual([]);
    // the missing part shows up afterwards: it belongs to a dead snapshot
    t.model.applySnapshotPart(part('s1', 3, 2, 3, [stored('b', 2)]));
    t.model.applySnapshotPart(part('s1', 3, 3, 3, [stored('c', 3)]));
    expect(t.ids()).toEqual([]);
    expect(t.model.status).toBe('loading');
  });

  it('a part whose head was never seen is ignored (no assembly to put it in)', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 2, objectCount: 2 }));
    t.model.applySnapshotPart(part('s1', 2, 2, 2, [stored('b', 2)]));
    expect(t.model.assembling).toBe(false);
    expect(t.resyncs).toEqual([]);
    expect(t.ids()).toEqual([]);
  });

  it('a duplicated part is ignored: the objects are not counted twice and the assembly still completes', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 3, objectCount: 4 }));
    const p1 = part('s1', 3, 1, 2, [stored('a', 1), stored('b', 2)], meta({ version: 3, objectCount: 4 }));
    t.model.applySnapshotPart(p1);
    t.model.applySnapshotPart(p1);
    t.model.applySnapshotPart(part('s1', 3, 2, 2, [stored('c', 3)]));
    expect(t.ids()).toEqual(['a', 'b', 'c']);
    expect(t.model.stats().missing).toBe(1); // 4 declared, 3 delivered: a repeated part must not make up the difference
    expect(t.resyncs).toEqual([]);
  });

  it('a new snapshotId supersedes the one in flight (its partial content is dropped); a late part of the old one is ignored', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 3, objectCount: 2 }));
    t.model.applySnapshotPart(part('old', 3, 1, 2, [stored('x', 1)], meta({ version: 3, objectCount: 2 })));
    t.model.applySnapshotPart(part('new', 4, 1, 2, [stored('a', 1)], meta({ version: 4, objectCount: 2 })));
    t.model.applySnapshotPart(part('old', 3, 2, 2, [stored('y', 2)])); // late part of the superseded id
    expect(t.ids()).toEqual([]);
    expect(t.model.assembling).toBe(true);
    t.model.applySnapshotPart(part('new', 4, 2, 2, [stored('b', 2)]));
    expect(t.ids()).toEqual(['a', 'b']);
    expect(t.model.version).toBe(4);
    expect(t.log.abandoned).toBe(0); // superseding is not a failure
  });

  it('a late or repeated part of a FINISHED snapshot is ignored', () => {
    const t = loaded();
    t.model.applySnapshotPart(part('s0', 3, 1, 1, [stored('zzz', 3)], meta({ version: 3, objectCount: 1 })));
    expect(t.ids()).toEqual(['a', 'b', 'c']);
  });

  it('a part that contradicts its snapshot (other parts count or version) breaks the assembly', () => {
    for (const bad of [part('s1', 3, 2, 4, []), part('s1', 9, 2, 3, [])]) {
      const t = setup();
      t.model.join(ROOM, meta({ version: 3, objectCount: 1 }));
      t.model.applySnapshotPart(part('s1', 3, 1, 3, [stored('a', 1)], meta({ version: 3, objectCount: 1 })));
      t.model.applySnapshotPart(bad);
      expect(t.resyncs).toEqual(['order']);
      expect(t.model.assembling).toBe(false);
    }
  });

  it('refuses a snapshot with more parts than a full board can have, and one with more objects than the quota', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 3, objectCount: 1 }));
    t.model.applySnapshotPart(part('s1', 3, 1, SNAPSHOT_PARTS_MAX + 1, [stored('a', 1)], meta({ version: 3, objectCount: 1 })));
    expect(t.model.assembling).toBe(false);
    expect(t.log.abandoned).toBe(1);
    const many = (n: number): WbSnapshot['objects'] => Array.from({ length: n }, (_, i) => stored(`o${String(i)}`, 1));
    t.model.applySnapshotPart(part('s2', 3, 1, 2, many(3000), meta({ version: 3, objectCount: 5000 })));
    t.model.applySnapshotPart(part('s2', 3, 2, 2, many(3000)));
    expect(t.model.assembling).toBe(false);
    expect(t.ids()).toEqual([]);
    expect(t.log.abandoned).toBe(2);
  });

  it('a snapshot older than the version of the join is stale: not applied, a new one is asked for', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 10, objectCount: 1 }));
    t.model.applySnapshotPart(part('s1', 4, 1, 1, [stored('a', 1)], meta({ version: 4, objectCount: 1 })));
    expect(t.ids()).toEqual([]);
    expect(t.resyncs).toEqual(['stale']);
    expect(t.model.status).toBe('loading');
  });

  it('what does not open stays in the model as an opaque entry and is counted: sealed, refused by the rules, declared but not delivered', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 6, objectCount: 5 }));
    t.model.applySnapshotPart(
      part('s1', 6, 1, 1, [stored('ok', 1), stored('sealed', 2, sealed), stored('bad', 3, { type: 'video' }), stored('evil', 4, { type: 'image', src: 'http://x.example/a.png' })], meta({ version: 6, objectCount: 5 })),
    );
    expect(t.ids()).toEqual(['ok', 'sealed', 'bad', 'evil']);
    expect(t.model.get('sealed')).toMatchObject({ body: null, opaque: 'sealed' });
    expect(t.model.get('bad')).toMatchObject({ body: null, opaque: 'invalid' });
    expect(t.model.get('evil')).toMatchObject({ body: null, opaque: 'invalid' });
    expect(t.model.get('ok')?.body).toEqual({ type: 'rect', left: 1 });
    expect(t.model.stats()).toEqual({ objects: 1, opaque: 3, missing: 1 }); // the hub has 5: one never reached us (dropped by the codec)
    expect(t.model.status).toBe('ready');
  });

  it('an object the hub accepted is admitted whatever the length of its numbers once re-serialised (the verdict is the hub\'s)', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 2, objectCount: 1 }));
    const wire = `{"type":"rect","a":[${'1e15,'.repeat(89_999)}1e15]}`;
    t.model.applySnapshotPart(part('s1', 2, 1, 1, [stored('big', 2, JSON.parse(wire))], meta({ version: 2, objectCount: 1 })));
    expect(t.model.get('big')).toMatchObject({ opaque: null });
    expect(t.model.get('big')?.body).not.toBeNull();
    expect(t.model.stats()).toEqual({ objects: 1, opaque: 0, missing: 0 });
  });

  it('the model keeps its own copy: the frame can be changed afterwards without touching the board', () => {
    const t = loaded();
    const frame = up('a', 4, { type: 'rect', left: 1, nested: { v: 1 } });
    t.model.applyUpsert(frame);
    (frame.payload.object as Record<string, unknown>)['left'] = 99;
    ((frame.payload.object as Record<string, unknown>)['nested'] as Record<string, unknown>)['v'] = 99;
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 1, nested: { v: 1 } });
  });

  it('a resume keeps what is shown until the snapshot arrives, then announces ONLY the difference', () => {
    const t = loaded([['a', 1], ['b', 2], ['c', 3]]);
    t.model.join(ROOM, meta({ version: 6, objectCount: 3 }));
    expect(t.model.status).toBe('loading');
    expect(t.ids()).toEqual(['a', 'b', 'c']); // no flicker while waiting
    expect(t.changes).toEqual([]);
    // b changed, c is gone, d is new, a is the same
    t.model.applySnapshotPart(part('s9', 6, 1, 1, [stored('a', 1), stored('b', 5, { type: 'circle' }), stored('d', 6)], meta({ version: 6, objectCount: 3 })));
    expect(t.changes).toEqual([{ kind: 'snapshot', upserted: ['b', 'd'], removed: ['c'], reordered: false }]);
    expect(t.ids()).toEqual(['a', 'b', 'd']);
  });

  it('says when the stacking order of the objects that stay has changed, and not when only the numbers moved', () => {
    const moved = loaded([['a', 1], ['b', 2], ['c', 3]]);
    moved.model.join(ROOM, meta({ version: 6, objectCount: 3 }));
    moved.model.applySnapshotPart(part('s9', 6, 1, 1, [stored('c', 3), stored('b', 2), stored('a', 1)], meta({ version: 6, objectCount: 3 })));
    expect(moved.changes).toEqual([{ kind: 'snapshot', upserted: [], removed: [], reordered: true }]);
    expect(moved.ids()).toEqual(['c', 'b', 'a']);

    // an object below was removed: every z after it moved down by one, but nothing changed for the canvas
    const renumbered = loaded([['a', 1], ['b', 2], ['c', 3]]);
    renumbered.model.join(ROOM, meta({ version: 6, objectCount: 2 }));
    renumbered.model.applySnapshotPart(part('s9', 6, 1, 1, [stored('b', 2), stored('c', 3)], meta({ version: 6, objectCount: 2 })));
    expect(renumbered.changes).toEqual([{ kind: 'snapshot', upserted: [], removed: ['a'], reordered: false }]);
    expect(renumbered.model.get('b')?.z).toBe(1);

    // the same board again: no event at all
    const same = loaded([['a', 1], ['b', 2], ['c', 3]]);
    same.model.join(ROOM, meta({ version: 3, objectCount: 3 }));
    same.model.applySnapshotPart(part('s9', 3, 1, 1, [stored('a', 1), stored('b', 2), stored('c', 3)], meta({ version: 3, objectCount: 3 })));
    expect(same.changes).toEqual([]);
    expect(same.model.status).toBe('ready');
  });

  it('a join of another room clears everything (and says so); a join of an empty board removes what was there', () => {
    const t = loaded();
    t.model.join('room-2', meta({ version: 2 }));
    expect(t.changes).toContainEqual({ kind: 'reset' });
    expect(t.ids()).toEqual([]);
    expect(t.model.room).toBe('room-2');
    expect(t.model.status).toBe('ready');

    const u = loaded();
    u.model.join(ROOM, meta({ version: 8 })); // same room, the board was emptied meanwhile
    expect(u.changes).toEqual([{ kind: 'snapshot', upserted: [], removed: ['a', 'b', 'c'], reordered: false }]);
    expect(u.model.version).toBe(8);
  });

  it('a snapshot never moves the version back inside a room: the join is what sets it (a room that was recreated)', () => {
    const t = loaded(); // version 3
    t.model.join(ROOM, meta({ version: 1, objectCount: 1 }));
    expect(t.model.version).toBe(1);
    t.model.applySnapshotPart(part('s7', 1, 1, 1, [stored('n', 1)], meta({ version: 1, objectCount: 1 })));
    expect(t.ids()).toEqual(['n']);
    expect(t.model.version).toBe(1);
  });
});

describe('frames of the hub: applied in version order', () => {
  it('applies version + 1 and ignores what is already covered', () => {
    const t = loaded();
    t.model.applyUpsert(up('a', 4, rect(40)));
    t.model.applyUpsert(up('a', 4, rect(41))); // duplicate
    t.model.applyUpsert(up('a', 2, rect(42))); // older
    t.model.applyRemove(rm('b', 5));
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 40 });
    expect(t.ids()).toEqual(['a', 'c']);
    expect(t.model.version).toBe(5);
    expect(t.resyncs).toEqual([]);
  });

  it('a version gap stops the application, holds the frame and asks for a snapshot; the snapshot then settles it', () => {
    const t = loaded(); // version 3
    t.model.applyUpsert(up('a', 6, rect(60))); // 4 and 5 missing
    expect(t.resyncs).toEqual(['gap']);
    expect(t.model.status).toBe('loading');
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 1 });
    // frames while loading are held, not applied (and each one repeats the request: sync.ts keeps ONE in flight)
    t.model.applyUpsert(up('c', 7, rect(70)));
    expect(t.model.get('c')?.body).toEqual({ type: 'rect', left: 3 });
    expect(t.resyncs).toEqual(['gap']);
    // the snapshot is frozen at 6: it already contains frame 6; frame 7 comes after it and is applied on top
    t.model.applySnapshotPart(part('s1', 6, 1, 1, [stored('a', 6, rect(60)), stored('b', 2), stored('c', 3)], meta({ version: 6, objectCount: 3 })));
    expect(t.model.version).toBe(7);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 60 });
    expect(t.model.get('c')?.body).toEqual({ type: 'rect', left: 70 });
    expect(t.model.status).toBe('ready');
  });

  it('frames older than the snapshot that was waited for are dropped, those after it applied in order', () => {
    const t = loaded();
    t.model.applyUpsert(up('a', 5, rect(50))); // gap (4 missing)
    t.model.applyRemove(rm('c', 6));
    t.model.applyUpsert(up('b', 7, rect(70)));
    t.model.applyUpsert(up('b', 8, rect(80)));
    t.model.applySnapshotPart(part('s1', 6, 1, 1, [stored('a', 5, rect(50)), stored('b', 2)], meta({ version: 6, objectCount: 2 })));
    // 5 and 6 are inside the snapshot, 7 and 8 follow it
    expect(t.model.version).toBe(8);
    expect(t.model.get('b')?.body).toEqual({ type: 'rect', left: 80 });
    expect(t.ids()).toEqual(['a', 'b']);
  });

  it('frames that arrive in the middle of an assembly wait for its end (live frames during a snapshot)', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 4, objectCount: 2 }));
    t.model.applySnapshotPart(part('s1', 4, 1, 2, [stored('a', 1)], meta({ version: 4, objectCount: 2 })));
    t.model.applyUpsert(up('a', 5, rect(55))); // beyond the snapshot, before its last part
    t.model.applyUpsert(up('z', 6, rect(66)));
    expect(t.ids()).toEqual([]);
    t.model.applySnapshotPart(part('s1', 4, 2, 2, [stored('b', 2)]));
    expect(t.model.version).toBe(6);
    expect(t.ids()).toEqual(['a', 'b', 'z']);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 55 });
  });

  it('what is held is bounded in number as the hub bounds it: past the limit the buffer is dropped and the snapshot is asked for, once', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 1, objectCount: 1 }));
    for (let i = 0; i < HELD_FRAMES_MAX; i++) t.model.applyUpsert(up('x', 2 + i, rect(i)));
    expect(t.resyncs).toEqual([]);
    for (let i = HELD_FRAMES_MAX; i < 3 * HELD_FRAMES_MAX; i++) t.model.applyUpsert(up('x', 2 + i, rect(i))); // twice the limit again: still one request
    expect(t.resyncs).toEqual(['overflow']); // once, however many frames follow
    // the snapshot is frozen after all of them: it covers what was dropped
    t.model.applySnapshotPart(part('s1', 300, 1, 1, [stored('a', 1), stored('x', 300)], meta({ version: 300, objectCount: 2 })));
    expect(t.model.version).toBe(300);
    expect(t.model.status).toBe('ready');
    expect(t.ids()).toEqual(['a', 'x']);
  });

  it('... and in bytes (2 MiB as at the hub): a few large objects are enough', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 1, objectCount: 1 }));
    const big = (n: number): unknown => ({ type: 'rect', pad: 'a'.repeat(n) });
    for (let i = 0; i < 3; i++) t.model.applyUpsert(up('x', 2 + i, big(600_000)));
    expect(t.resyncs).toEqual([]);
    t.model.applyUpsert(up('x', 5, big(600_000)));
    expect(t.resyncs).toEqual(['overflow']);
    t.model.applyUpsert(up('x', 6, big(600_000)));
    expect(t.resyncs).toEqual(['overflow']);
    expect(HELD_BYTES_MAX).toBe(2 << 20);
    // the overflow flag is gone once the snapshot is applied: the next gap asks again
    t.model.applySnapshotPart(part('s1', 6, 1, 1, [stored('a', 1)], meta({ version: 6, objectCount: 1 })));
    t.model.applyUpsert(up('x', 9, rect(1)));
    expect(t.resyncs).toEqual(['overflow', 'gap']);
    for (let i = 0; i < 4; i++) t.model.applyUpsert(up('x', 10 + i, big(600_000))); // and the bound works again
    expect(t.resyncs).toEqual(['overflow', 'gap', 'overflow']);
  });

  it('the byte bound counts UTF-8 bytes, not UTF-16 units: three objects of 400 000 two-byte characters are over 2 MiB', () => {
    const t = setup();
    t.model.join(ROOM, meta({ version: 1, objectCount: 1 }));
    const wide = (): unknown => ({ type: 'rect', pad: '\u00e9'.repeat(400_000) }); // 400 000 units, 800 000 bytes
    t.model.applyUpsert(up('x', 2, wide()));
    t.model.applyUpsert(up('x', 3, wide()));
    expect(t.resyncs).toEqual([]);
    t.model.applyUpsert(up('x', 4, wide()));
    expect(t.resyncs).toEqual(['overflow']);
  });

  it('a frame before any join asks for a snapshot (the model does not know the board yet)', () => {
    const t = setup();
    t.model.applyUpsert(up('a', 3, rect(1)));
    expect(t.resyncs).toEqual(['uninitialised']);
    expect(t.ids()).toEqual([]);
  });

  it('a frame while the request failed (status error) is held and does not ask again by itself', () => {
    const t = loaded();
    t.model.applyUpsert(up('a', 9, rect(1)));
    t.model.failLoad();
    expect(t.model.status).toBe('error');
    t.resyncs.length = 0;
    t.model.applyUpsert(up('a', 10, rect(2)));
    expect(t.resyncs).toEqual([]);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 1 });
  });

  it('bgcolor and clear are mutations with a version; clear announces itself and empties the board', () => {
    const t = loaded();
    t.model.applyAction({ action: 'bgcolor', color: '#00ff00', version: 4 });
    expect(t.model.background).toBe('#00ff00');
    expect(t.model.version).toBe(4);
    t.model.applyAction({ action: 'clear', version: 5 });
    expect(t.ids()).toEqual([]);
    expect(t.changes).toContainEqual({ kind: 'clear' });
    expect(t.model.version).toBe(5);
    // the others (open, close, lock, unlock, participant_names, undo, redo) do not touch version or objects
    for (const action of ['open', 'close', 'lock', 'unlock', 'participant_names', 'undo', 'redo']) t.model.applyAction({ action });
    expect(t.model.version).toBe(5);
    // a gap on a bgcolor is a gap like any other
    t.model.applyAction({ action: 'bgcolor', color: '#ff0000', version: 9 });
    expect(t.resyncs).toEqual(['gap']);
    expect(t.model.background).toBe('#00ff00');
  });

  it('a clear gives the objects with a pending local edit back (the edit is still shown)', () => {
    const t = loaded();
    t.model.stageUpsert('b', rect(77));
    t.changes.length = 0;
    t.model.applyAction({ action: 'clear', version: 4 });
    expect(t.changes.map((c) => c.kind)).toEqual(['clear', 'upsert']);
    expect(t.ids()).toEqual(['b']);
    expect(t.model.get('b')?.body).toEqual(rect(77));
  });
});

describe('paint order', () => {
  it('a new object goes on top, an upsert keeps its place', () => {
    const t = loaded();
    t.model.applyUpsert(up('n', 4, rect(1)));
    t.model.applyUpsert(up('a', 5, rect(2)));
    expect(t.ids()).toEqual(['a', 'b', 'c', 'n']);
    expect(t.model.get('a')?.z).toBe(1);
    expect(t.model.get('n')?.z).toBe(4);
  });

  it('what the hub restores after an undo gets its old place back; a plain new upsert does not', () => {
    const t = loaded(); // a(1) b(2) c(3)
    t.model.applyRemove(rm('b', 4));
    t.model.applyAction({ action: 'undo' }); // the toast that precedes the effect
    t.model.applyUpsert(up('b', 5, rect(9), SELF, BOB));
    expect(t.ids()).toEqual(['a', 'b', 'c']);
    expect(t.model.get('b')?.z).toBe(2);

    t.model.applyRemove(rm('b', 6));
    t.model.applyUpsert(up('b', 7, rect(9))); // same id, no undo: a new object
    expect(t.ids()).toEqual(['a', 'c', 'b']);
  });

  it('the old place is used once, by the first mutation after the undo', () => {
    const t = loaded();
    t.model.applyRemove(rm('b', 4));
    t.model.applyRemove(rm('a', 5));
    t.model.applyAction({ action: 'undo' });
    t.model.applyUpsert(up('a', 6, rect(1))); // restores a (z 1)
    t.model.applyUpsert(up('b', 7, rect(1))); // not announced as a restore: on top
    expect(t.ids()).toEqual(['a', 'c', 'b']);
  });

  it('a snapshot after a clear that was undone restores the order of the hub', () => {
    const t = loaded();
    t.model.applyAction({ action: 'clear', version: 4 });
    t.model.applyAction({ action: 'undo' });
    t.model.applySnapshotPart(part('s5', 5, 1, 1, [stored('c', 3), stored('a', 1), stored('b', 2)], meta({ version: 5, objectCount: 3 })));
    expect(t.ids()).toEqual(['c', 'a', 'b']);
  });
});

describe('local edits: optimistic apply and reconciliation by the hub version', () => {
  it('an edit is shown at once, announced as local, and settled by its echo and its ack in any order', () => {
    // echo first, then ack
    const t = loaded();
    const body = rect(10);
    const op = t.model.stageUpsert('a', body);
    expect(t.model.get('a')?.body).toBe(body);
    expect(t.changes).toEqual([{ kind: 'upsert', id: 'a', entry: expect.objectContaining({ body }) as unknown, local: true }]);
    expect(t.model.pendingEdits).toBe(1);
    t.changes.length = 0;
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 10 }, SELF)); // the hub's push of our own upsert
    expect(t.model.pendingEdits).toBe(0);
    expect(t.model.get('a')?.body).toBe(body); // our own body stays: nothing is repainted
    expect(t.model.confirmedEntry('a')).toMatchObject({ version: 4, body });
    expect(t.changes).toEqual([]);
    t.model.ackOp(op, 4); // late ack of an edit that is already settled
    expect(t.model.pendingEdits).toBe(0);
    expect(t.changes).toEqual([]);
  });

  it('the ack may arrive BEFORE the push: the edit stays until the push is applied, without a flash of the old state', () => {
    const t = loaded();
    const body = rect(10);
    const op = t.model.stageUpsert('a', body);
    t.changes.length = 0;
    t.model.ackOp(op, 4);
    expect(t.model.pendingEdits).toBe(1); // version 4 is not applied yet
    expect(t.model.get('a')?.body).toBe(body);
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 10 }, SELF));
    expect(t.model.pendingEdits).toBe(0);
    expect(t.model.get('a')?.body).toBe(body);
    expect(t.changes).toEqual([]);
  });

  it('a lost push is covered by the ack: once the version is reached (a snapshot) the edit leaves the overlay', () => {
    const t = loaded();
    const op = t.model.stageUpsert('a', rect(10));
    t.model.ackOp(op, 5);
    t.model.applyUpsert(up('z', 7, rect(1))); // gap: the push of version 4..6 never came
    expect(t.model.status).toBe('loading');
    expect(t.model.pendingEdits).toBe(1);
    t.changes.length = 0;
    t.model.applySnapshotPart(part('s1', 7, 1, 1, [stored('a', 5, { type: 'rect', left: 10 }), stored('b', 2), stored('c', 3), stored('z', 7)], meta({ version: 7, objectCount: 4 })));
    expect(t.model.pendingEdits).toBe(0);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 10 });
  });

  it('echoes out of order: the push of an older edit does not undo a newer one that is still pending', () => {
    const t = loaded();
    const first = rect(10);
    const second = rect(20);
    t.model.stageUpsert('a', first);
    t.model.stageUpsert('a', second);
    t.changes.length = 0;
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 10 }, SELF)); // echo of the FIRST
    expect(t.model.get('a')?.body).toBe(second);
    expect(t.model.pendingEdits).toBe(1);
    expect(t.model.confirmedEntry('a')?.body).toBe(first);
    expect(t.changes).toEqual([]);
    t.model.applyUpsert(up('a', 5, { type: 'rect', left: 20 }, SELF)); // echo of the second
    expect(t.model.get('a')?.body).toBe(second);
    expect(t.model.pendingEdits).toBe(0);
    expect(t.changes).toEqual([]);
  });

  it('acks of two edits of the same object match their pushes by version, whatever the order', () => {
    const t = loaded();
    const first = rect(10);
    const second = rect(20);
    const o1 = t.model.stageUpsert('a', first);
    const o2 = t.model.stageUpsert('a', second);
    t.model.ackOp(o2, 5);
    t.model.ackOp(o1, 4);
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 10 }, SELF));
    expect(t.model.pendingEdits).toBe(1); // the second waits for version 5
    expect(t.model.get('a')?.body).toBe(second);
    t.model.applyUpsert(up('a', 5, { type: 'rect', left: 20 }, SELF));
    expect(t.model.pendingEdits).toBe(0);
    expect(t.model.confirmedEntry('a')?.body).toBe(second);
  });

  describe('concurrent edits of the same object: the last version the hub applied wins', () => {
    it('another peer wrote first, ours came after: ours wins and nothing flickers', () => {
      const t = loaded();
      const mine = rect(10);
      t.model.stageUpsert('a', mine);
      t.changes.length = 0;
      t.model.applyUpsert(up('a', 4, { type: 'rect', left: 99 }, BOB)); // theirs, applied first by the hub
      expect(t.model.get('a')?.body).toBe(mine); // still shown: ours is pending
      expect(t.model.confirmedEntry('a')?.body).toEqual({ type: 'rect', left: 99 });
      expect(t.changes).toEqual([]);
      t.model.applyUpsert(up('a', 5, { type: 'rect', left: 10 }, SELF));
      expect(t.model.get('a')?.body).toBe(mine);
      expect(t.model.confirmedEntry('a')).toMatchObject({ version: 5, body: mine });
      expect(t.changes).toEqual([]);
    });

    it('ours was applied first, theirs after: once ours settles the board shows theirs, announced', () => {
      const t = loaded();
      const mine = rect(10);
      t.model.stageUpsert('a', mine);
      t.changes.length = 0;
      t.model.applyUpsert(up('a', 4, { type: 'rect', left: 10 }, SELF));
      t.model.applyUpsert(up('a', 5, { type: 'rect', left: 99 }, BOB));
      expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 99 });
      expect(t.changes).toEqual([{ kind: 'upsert', id: 'a', entry: expect.objectContaining({ body: { type: 'rect', left: 99 } }) as unknown, local: false }]);
    });

    it('theirs removes the object while ours is pending: ours stays shown, the hub order decides at the end', () => {
      const t = loaded();
      const mine = rect(10);
      t.model.stageUpsert('a', mine);
      t.model.applyRemove(rm('a', 4)); // removed first
      expect(t.model.get('a')?.body).toBe(mine);
      t.model.applyUpsert(up('a', 5, { type: 'rect', left: 10 }, SELF)); // our upsert recreates it
      expect(t.model.get('a')?.body).toBe(mine);
      expect(t.model.pendingEdits).toBe(0);
    });
  });

  it('a refused edit puts the confirmed state back and says so (an object that was new disappears)', () => {
    const t = loaded();
    const op = t.model.stageUpsert('a', rect(10));
    const added = t.model.stageUpsert('fresh', rect(5));
    t.changes.length = 0;
    t.model.failOp(op);
    t.model.failOp(added);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 1 });
    expect(t.model.has('fresh')).toBe(false);
    expect(t.changes.map((c) => [c.kind, 'id' in c ? c.id : '', 'local' in c ? c.local : null])).toEqual([
      ['upsert', 'a', false],
      ['remove', 'fresh', false],
    ]);
    expect(t.model.pendingEdits).toBe(0);
    t.model.failOp(op); // twice: nothing
    expect(t.changes).toHaveLength(2);
  });

  it('a removal is shown at once, settled by its push, and restored if refused', () => {
    const t = loaded();
    const op = t.model.stageRemove('b');
    expect(t.model.has('b')).toBe(false);
    expect(t.changes).toEqual([{ kind: 'remove', id: 'b', local: true }]);
    t.changes.length = 0;
    t.model.failOp(op);
    expect(t.model.get('b')?.body).toEqual({ type: 'rect', left: 2 });
    expect(t.changes.map((c) => c.kind)).toEqual(['upsert']);

    const op2 = t.model.stageRemove('b');
    t.changes.length = 0;
    t.model.applyRemove(rm('b', 4, SELF));
    expect(t.model.has('b')).toBe(false);
    expect(t.model.pendingEdits).toBe(0);
    expect(t.changes).toEqual([]);
    t.model.ackOp(op2, 4);
    expect(t.ids()).toEqual(['a', 'c']);
  });

  it('a new object gets a place on top at once and the hub order afterwards (it is announced only if the place changed)', () => {
    const t = loaded();
    t.model.stageUpsert('mine', rect(1));
    expect(t.ids()).toEqual(['a', 'b', 'c', 'mine']);
    t.changes.length = 0;
    // somebody else created an object just before ours was applied
    t.model.applyUpsert(up('theirs', 4, rect(2), CAL));
    t.model.applyUpsert(up('mine', 5, { type: 'rect', left: 1 }, SELF));
    expect(t.ids()).toEqual(['a', 'b', 'c', 'theirs', 'mine']);
  });

  it('a push of our own sender id for an object we did not edit (an undo of ours) is applied like any frame', () => {
    const t = loaded();
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 5 }, SELF, SELF));
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 5 });
    expect(t.model.confirmedEntry('a')?.authorId).toBe(SELF);
  });

  it('without a known peer id nothing is taken for our own echo', () => {
    const t = setup(null);
    t.model.join(ROOM, meta({ version: 0 }));
    const mine = rect(1);
    t.model.stageUpsert('a', mine);
    t.model.applyUpsert(up('a', 1, { type: 'rect', left: 1 }, SELF));
    expect(t.model.pendingEdits).toBe(1);
    expect(t.model.confirmedEntry('a')?.body).not.toBe(mine);
  });
});

describe('a snapshot or a frame during a local drag', () => {
  it('changes to an object the canvas holds are kept, not announced; abandoning the drag announces the outcome', () => {
    const t = loaded();
    t.model.beginEdit('a');
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 99 })); // somebody moved it meanwhile
    t.model.applyUpsert(up('b', 5, { type: 'rect', left: 55 }));
    expect(t.changes.map((c) => ('id' in c ? c.id : c.kind))).toEqual(['b']);
    expect(t.model.confirmedEntry('a')?.body).toEqual({ type: 'rect', left: 99 });
    t.changes.length = 0;
    t.model.endEdit('a', false);
    expect(t.changes).toEqual([{ kind: 'upsert', id: 'a', entry: expect.objectContaining({ body: { type: 'rect', left: 99 } }) as unknown, local: false }]);
    expect(t.model.isEditing('a')).toBe(false);
  });

  it('a committed drag announces nothing at the end: the final upsert follows and wins over what arrived meanwhile', () => {
    const t = loaded();
    t.model.beginEdit('a');
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 99 }));
    t.changes.length = 0;
    t.model.endEdit('a', true);
    expect(t.changes).toEqual([]);
    const final = rect(7);
    const op = t.model.stageUpsert('a', final);
    expect(t.model.get('a')?.body).toBe(final);
    t.model.applyUpsert(up('a', 5, { type: 'rect', left: 7 }, SELF));
    t.model.ackOp(op, 5);
    expect(t.model.get('a')?.body).toBe(final);
    expect(t.model.confirmedEntry('a')?.version).toBe(5);
  });

  it('a snapshot during the drag replaces the confirmed state but does not touch what the canvas holds; others are announced', () => {
    const t = loaded();
    t.model.beginEdit('a');
    t.model.applyUpsert(up('z', 9, rect(1))); // gap
    t.changes.length = 0;
    t.model.applySnapshotPart(part('s2', 9, 1, 1, [stored('a', 8, { type: 'circle' }), stored('b', 2), stored('z', 9)], meta({ version: 9, objectCount: 3 })));
    expect(t.changes).toEqual([{ kind: 'snapshot', upserted: ['z'], removed: ['c'], reordered: false }]); // `a` changed, but it is held
    expect(t.model.confirmedEntry('a')?.body).toEqual({ type: 'circle' });
    t.model.endEdit('a', false);
    expect(t.changes.at(-1)).toMatchObject({ kind: 'upsert', id: 'a' });
  });

  it('a snapshot that deletes the dragged object: abandoning announces its removal, committing re-creates it', () => {
    const abandon = loaded();
    abandon.model.beginEdit('a');
    abandon.model.join(ROOM, meta({ version: 9, objectCount: 1 }));
    abandon.model.applySnapshotPart(part('s2', 9, 1, 1, [stored('b', 2)], meta({ version: 9, objectCount: 1 })));
    abandon.changes.length = 0;
    abandon.model.endEdit('a', false);
    expect(abandon.changes).toEqual([{ kind: 'remove', id: 'a', local: false }]);

    const commit = loaded();
    commit.model.beginEdit('a');
    commit.model.join(ROOM, meta({ version: 9, objectCount: 1 }));
    commit.model.applySnapshotPart(part('s2', 9, 1, 1, [stored('b', 2)], meta({ version: 9, objectCount: 1 })));
    commit.model.endEdit('a', true);
    commit.model.stageUpsert('a', rect(3));
    expect(commit.model.get('a')?.body).toEqual(rect(3));
  });

  it('a pending local edit survives a snapshot: it stays on top until the hub settles it', () => {
    const t = loaded();
    const mine = rect(10);
    const op = t.model.stageUpsert('a', mine);
    t.model.join(ROOM, meta({ version: 6, objectCount: 2 })); // reconnection
    t.model.applySnapshotPart(part('s2', 6, 1, 1, [stored('a', 2, { type: 'circle' }), stored('b', 3)], meta({ version: 6, objectCount: 2 })));
    expect(t.model.get('a')?.body).toBe(mine);
    expect(t.model.confirmedEntry('a')?.body).toEqual({ type: 'circle' });
    t.model.failOp(op); // the request never reached the hub (client.disconnected)
    expect(t.model.get('a')?.body).toEqual({ type: 'circle' });
  });
});

describe('a room with #clavis: only what the codec opened is drawable', () => {
  const keyed = (): ReturnType<typeof setup> & { opened: object } => {
    const t = setup();
    const opened = { type: 'rect', left: 1 };
    // rebuild the model with the invariant on (setup() has none)
    const model = new WhiteboardModel({ resync: () => undefined }, { selfId: () => SELF, requireOpened: () => true });
    model.join(ROOM, meta({ version: 1 }));
    return { ...t, model, opened };
  };

  it('plaintext that was not opened is opaque, live and in a snapshot; a sealed wrapper is opaque as ever', () => {
    const t = keyed();
    t.model.applyUpsert(up('a', 2, { type: 'i-text', text: 'from the server' }));
    expect(t.model.get('a')).toMatchObject({ body: null, opaque: 'invalid' });
    t.model.applyUpsert(up('w', 3, sealed));
    expect(t.model.get('w')).toMatchObject({ body: null, opaque: 'sealed' });
    t.model.join(ROOM, meta({ version: 5, objectCount: 1 }));
    t.model.applySnapshotPart(part('s1', 5, 1, 1, [stored('p', 4, { type: 'rect' })], meta({ version: 5, objectCount: 1 })));
    expect(t.model.get('p')).toMatchObject({ body: null, opaque: 'invalid' });
    expect(t.model.stats()).toMatchObject({ objects: 0, opaque: 1 });
  });

  it('what a local edit shows is ours and stays drawable (it never came from the network)', () => {
    const t = keyed();
    const mine = rect(5);
    t.model.stageUpsert('m', mine);
    expect(t.model.get('m')?.body).toBe(mine);
    t.model.applyUpsert(up('m', 2, { type: 'rect', left: 5 }, SELF));
    expect(t.model.get('m')?.body).toBe(mine); // our own echo keeps our body
  });
});

describe('reannounce', () => {
  it('announces the view of an object (also a held one) as it is now, never as local; absent means remove', () => {
    const t = loaded();
    t.model.beginEdit('a');
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 99 }));
    t.model.endEdit('a', true);
    t.changes.length = 0;
    t.model.reannounce('a');
    expect(t.changes).toEqual([{ kind: 'upsert', id: 'a', entry: expect.objectContaining({ body: { type: 'rect', left: 99 } }) as unknown, local: false }]);
    t.changes.length = 0;
    t.model.reannounce('nobody');
    expect(t.changes).toEqual([{ kind: 'remove', id: 'nobody', local: false }]);
  });

  it('forgets what was held for the object: it is not announced a second time at the end of an abandoned edit', () => {
    const t = loaded();
    t.model.beginEdit('a');
    t.model.applyUpsert(up('a', 4, { type: 'rect', left: 99 }));
    t.model.reannounce('a');
    t.changes.length = 0;
    t.model.endEdit('a', false);
    expect(t.changes).toEqual([]);
  });
});

describe('what comes from the network is admitted through the sanitiser', () => {
  it('a live object that breaks the rules is kept opaque (the version stays coherent) and never drawable', () => {
    const t = loaded();
    t.model.applyUpsert(up('a', 4, { type: 'image', src: 'javascript:alert(1)' }));
    expect(t.model.get('a')).toMatchObject({ body: null, opaque: 'invalid', version: 4 });
    expect(t.model.version).toBe(4);
    expect(t.model.stats()).toMatchObject({ opaque: 1, objects: 2 });
    t.model.applyUpsert(up('a', 5, { type: 'rect' })); // a good one replaces it
    expect(t.model.stats().opaque).toBe(0);
  });

  it('a sealed object that nobody opened (no key here) is opaque', () => {
    const t = loaded();
    t.model.applyUpsert(up('n', 4, sealed));
    expect(t.model.get('n')).toMatchObject({ body: null, opaque: 'sealed' });
  });

  it('types are normalised on admission (an object from a client with another Fabric version)', () => {
    const t = loaded();
    t.model.applyUpsert(up('n', 4, { type: 'IText', text: 'hi' }));
    expect(t.model.get('n')?.body).toEqual({ type: 'i-text', text: 'hi' });
  });
});

describe('lifecycle', () => {
  it('ordered() is the same array until something changes, and sorted by paint order', () => {
    const t = loaded();
    const a = t.model.ordered();
    expect(t.model.ordered()).toBe(a);
    t.model.applyUpsert(up('n', 4, rect(1)));
    const b = t.model.ordered();
    expect(b).not.toBe(a);
    expect(b.map(([id]) => id)).toEqual(['a', 'b', 'c', 'n']);
    expect(t.model.size).toBe(4);
  });

  it('reset empties the model and says so; the next frame asks for a snapshot', () => {
    const t = loaded();
    t.model.stageUpsert('a', rect(1));
    t.changes.length = 0;
    t.model.reset();
    expect(t.changes).toEqual([{ kind: 'reset' }]);
    expect(t.ids()).toEqual([]);
    expect(t.model.status).toBe('idle');
    expect(t.model.version).toBe(0);
    expect(t.model.pendingEdits).toBe(0);
    expect(t.model.room).toBeNull();
  });

  it('dispose is idempotent, drops the listeners and ignores everything afterwards', () => {
    const t = loaded();
    t.model.dispose();
    t.model.dispose();
    t.changes.length = 0;
    t.model.applyUpsert(up('a', 4, rect(1)));
    t.model.join(ROOM, meta({ version: 2 }));
    t.model.applySnapshotPart(part('s9', 2, 1, 1, [stored('a', 1)], meta({ version: 2, objectCount: 1 })));
    expect(t.changes).toEqual([]);
    expect(t.ids()).toEqual([]);
    expect(t.resyncs).toEqual([]);
  });

  it('a listener that throws does not break the model or the other listeners', () => {
    const t = loaded();
    const seen: string[] = [];
    t.model.subscribe(() => {
      throw new Error('boom');
    });
    t.model.subscribe((c) => seen.push(c.kind));
    t.model.applyUpsert(up('a', 4, rect(1)));
    expect(seen).toEqual(['upsert']);
    expect(t.model.get('a')?.body).toEqual({ type: 'rect', left: 1 });
  });

  it('an unsubscribed listener hears nothing more', () => {
    const t = loaded();
    const seen: string[] = [];
    const off = t.model.subscribe((c) => seen.push(c.kind));
    off();
    t.model.applyUpsert(up('a', 4, rect(1)));
    expect(seen).toEqual([]);
  });
});

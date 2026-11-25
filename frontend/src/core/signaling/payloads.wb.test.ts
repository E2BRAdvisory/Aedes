/** Validation of the whiteboard frames on the receiving side (P5-T05): the model consumes them, so they are checked in full. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeFrame } from './codec';
import { ackCheckFor, S2C_PAYLOAD_CHECKS, SHAPE_ONLY_TYPES, validationLevel } from './payloads';
import { WbAuthorNameMaxLen, WbCoordinateMax, WbObjectsMax, type S2CMessageType } from './protocol.gen';

const GOLDEN = join(import.meta.dirname, '../../../../backend/internal/protocol/testdata/golden/s2c');
const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';

const golden = (type: string, name: string): string => readFileSync(join(GOLDEN, type, `${name}.json`), 'utf8');
const wbTypes: S2CMessageType[] = ['wb.snapshot', 'wb.object.upsert', 'wb.object.remove', 'wb.pointer', 'wb.action'];

function frame(type: string, payload: unknown, sender: string | undefined = PEER): string {
  return JSON.stringify({ id: ID, type, roomId: 'progetto-alpha', ...(sender ? { senderId: sender } : {}), payload, timestamp: 1 });
}
const ok = (type: string, payload: unknown): boolean => decodeFrame(frame(type, payload)).ok;

describe('wb.* frames are validated in full (the model consumes every one of them)', () => {
  it('none of them is shape-only any more, and every one has a check', () => {
    for (const t of wbTypes) {
      expect(validationLevel(t), t).toBe('full');
      expect(SHAPE_ONLY_TYPES).not.toContain(t);
      expect(S2C_PAYLOAD_CHECKS[t], t).toBeTypeOf('function');
    }
  });

  it.each(wbTypes)('%s: the golden fixtures of the hub decode, the invalid ones do not', (type) => {
    for (const name of ['valid-min', 'valid-unknown-member', ...(type === 'wb.pointer' || type === 'wb.action' ? ['valid-max'] : [])]) {
      expect(decodeFrame(golden(type, name)).ok, `${type}/${name}`).toBe(true);
    }
    expect(decodeFrame(golden(type, 'invalid-member-wrong-type')).ok, `${type}/invalid-member-wrong-type`).toBe(false);
  });

  describe('wb.action: only bgcolor and clear carry a version (the hub sets none on the others)', () => {
    it('accepts what the hub really sends', () => {
      for (const p of [
        { action: 'open' },
        { action: 'close' },
        { action: 'lock' },
        { action: 'unlock' },
        { action: 'undo' },
        { action: 'redo' },
        { action: 'participant_names', enabled: false },
        { action: 'bgcolor', color: '#a1B2c3', version: 4 },
        { action: 'clear', version: 5 },
        { action: 'lock', version: 9 }, // a version where none is needed is harmless
      ]) {
        expect(ok('wb.action', p), JSON.stringify(p)).toBe(true);
      }
    });

    it('refuses what the hub never sends', () => {
      for (const p of [
        {},
        { action: 'explode' },
        { action: 'bgcolor', version: 4 },
        { action: 'bgcolor', color: 'red', version: 4 },
        { action: 'bgcolor', color: '#112233' },
        { action: 'clear' },
        { action: 'participant_names' },
        { action: 'participant_names', enabled: 'no' },
        { action: 'undo', version: -1 },
        { action: 'undo', version: 1.5 },
      ]) {
        expect(ok('wb.action', p), JSON.stringify(p)).toBe(false);
      }
    });
  });

  describe('wb.pointer', () => {
    it('x and y are finite and inside the canvas bounds of the hub; active is a boolean', () => {
      expect(ok('wb.pointer', { x: WbCoordinateMax, y: -WbCoordinateMax, active: false })).toBe(true);
      for (const p of [
        { x: WbCoordinateMax + 0.5, y: 0, active: true },
        { x: 0, y: -WbCoordinateMax - 1, active: true },
        { x: '1', y: 0, active: true },
        { x: 0, y: 0 },
        { x: 0, y: 0, active: 1 },
        { y: 0, active: true },
      ]) {
        expect(ok('wb.pointer', p), JSON.stringify(p)).toBe(false);
      }
      // JSON cannot carry NaN or Infinity; a number too large for a double reads as Infinity and is refused
      expect(decodeFrame('{"id":"' + ID + '","type":"wb.pointer","senderId":"' + PEER + '","payload":{"x":1e999,"y":0,"active":true},"timestamp":1}').ok).toBe(false);
    });
  });

  describe('wb.snapshot', () => {
    const obj = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ objectId: 'o:1', object: { type: 'rect' }, version: 3, authorId: PEER, authorName: 'Ada', ...over });
    const meta = { version: 3, objectCount: 1, locked: false, participantNames: true, open: true };
    const part = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ snapshotId: 's1', version: 3, part: 1, parts: 1, meta, objects: [obj()], ...over });
    const noMeta = (p: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'meta'));

    it('numbering and metadata follow WbSnapshot.Validate: meta in part 1 and only there, part within parts', () => {
      expect(ok('wb.snapshot', part())).toBe(true);
      expect(ok('wb.snapshot', noMeta(part({ part: 2, parts: 3 })))).toBe(true);
      expect(ok('wb.snapshot', noMeta(part()))).toBe(false); // part 1 without meta
      expect(ok('wb.snapshot', part({ part: 2, parts: 2 }))).toBe(false); // meta in part 2
      expect(ok('wb.snapshot', noMeta(part({ part: 3, parts: 2 })))).toBe(false);
      expect(ok('wb.snapshot', noMeta(part({ part: 0, parts: 2 })))).toBe(false);
      expect(ok('wb.snapshot', part({ parts: WbObjectsMax + 1 }))).toBe(false);
      expect(ok('wb.snapshot', part({ snapshotId: '' }))).toBe(false);
      expect(ok('wb.snapshot', part({ snapshotId: 'x'.repeat(65) }))).toBe(false);
    });

    it('every stored object is checked: id grammar, version, author, name length, the object itself an object', () => {
      expect(ok('wb.snapshot', part({ objects: [] }))).toBe(true);
      for (const bad of [
        obj({ objectId: 'bad id' }),
        obj({ objectId: 'a/b' }),
        obj({ version: -1 }),
        obj({ version: 'x' }),
        obj({ authorId: 'nobody' }),
        obj({ authorName: 'n'.repeat(WbAuthorNameMaxLen + 1) }),
        obj({ object: 'rect' }),
        obj({ object: null }),
        { objectId: 'o:2' },
      ]) {
        expect(ok('wb.snapshot', part({ objects: [obj(), bad] })), JSON.stringify(bad)).toBe(false);
      }
      expect(ok('wb.snapshot', part({ objects: [obj({ authorName: 'n'.repeat(WbAuthorNameMaxLen) })] }))).toBe(true);
    });

    it('a sealed object is a valid stored object (the codec opens it, the model keeps it opaque if nobody did)', () => {
      expect(ok('wb.snapshot', part({ objects: [obj({ object: { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' } })] }))).toBe(true);
    });
  });

  describe('wb.object.upsert / remove', () => {
    it('the author name is at most 40 code points, like the hub stamps it', () => {
      const p = (authorName: string): unknown => ({ objectId: 'o:1', version: 1, authorId: PEER, authorName, object: { type: 'rect' } });
      expect(ok('wb.object.upsert', p('n'.repeat(WbAuthorNameMaxLen)))).toBe(true);
      expect(ok('wb.object.upsert', p('n'.repeat(WbAuthorNameMaxLen + 1)))).toBe(false);
    });
    it('objectId follows the grammar on both', () => {
      expect(ok('wb.object.remove', { objectId: 'bad id', version: 1 })).toBe(false);
      expect(ok('wb.object.upsert', { objectId: '', version: 1, authorId: PEER, authorName: 'A', object: {} })).toBe(false);
    });
  });
});

describe('the result of wb.snapshot.get is checked', () => {
  const check = ackCheckFor('wb.snapshot.get');
  it('has a check, which wants the id, the version and a part count within the quota', () => {
    expect(check).toBeTypeOf('function');
    expect(check?.({ snapshotId: 's', version: 3, parts: 2 }, '/result')).toBeNull();
    for (const bad of [{}, { snapshotId: 's', version: 3 }, { snapshotId: '', version: 3, parts: 1 }, { snapshotId: 's', version: -1, parts: 1 }, { snapshotId: 's', version: 3, parts: 0 }, { snapshotId: 's', version: 3, parts: WbObjectsMax + 1 }]) {
      expect(check?.(bad, '/result'), JSON.stringify(bad)).not.toBeNull();
    }
  });
});

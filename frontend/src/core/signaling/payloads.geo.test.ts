/** Validation of the geo.* frames on the receiving side (P5-T25): the geolocation session consumes them, so they are checked in full. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeFrame } from './codec';
import { S2C_PAYLOAD_CHECKS, SHAPE_ONLY_TYPES, validationLevel } from './payloads';
import { sanitizeGeoPosition } from './sealedFields';
import type { S2CMessageType } from './protocol.gen';

const GOLDEN = join(import.meta.dirname, '../../../../backend/internal/protocol/testdata/golden/s2c');
const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const REQ = '0190a5c2-7e00-7000-8000-0000000000b1';
const types: S2CMessageType[] = ['geo.request', 'geo.grant', 'geo.deny'];
const POS = { lat: 45.5, lon: 9.1, accuracy: 12, timestamp: 1_700_000_000_000 };
const SEALED = { enc: 'A256GCM', iv: 'x'.repeat(16), ct: 'y'.repeat(40) };

const golden = (type: string, name: string): string => readFileSync(join(GOLDEN, type, `${name}.json`), 'utf8');
const ok = (type: string, payload: unknown): boolean => decodeFrame(JSON.stringify({ id: ID, type, roomId: 'progetto-alpha', senderId: PEER, payload, timestamp: 1 })).ok;

describe('geo.* frames are validated in full', () => {
  it('none of them is shape-only any more, and every one has a check', () => {
    for (const t of types) {
      expect(validationLevel(t), t).toBe('full');
      expect(SHAPE_ONLY_TYPES).not.toContain(t);
      expect(S2C_PAYLOAD_CHECKS[t], t).toBeTypeOf('function');
    }
  });

  it.each(types)('%s: the golden fixtures of the hub decode, the invalid ones do not', (type) => {
    for (const name of ['valid-min', 'valid-max', 'valid-unknown-member']) expect(decodeFrame(golden(type, name)).ok, `${type}/${name}`).toBe(true);
    for (const name of ['invalid-member-wrong-type', 'invalid-payload-not-object']) expect(decodeFrame(golden(type, name)).ok, `${type}/${name}`).toBe(false);
  });

  it('geo.request needs a UUIDv7 request id', () => {
    expect(ok('geo.request', { requestId: REQ })).toBe(true);
    for (const requestId of ['', 'abc', '0190a5c2-7e00-4000-8000-0000000000b1', 7, null]) expect(ok('geo.request', { requestId }), String(requestId)).toBe(false);
    expect(ok('geo.request', {})).toBe(false);
  });

  it('geo.deny: the three reasons and nothing else', () => {
    for (const reason of ['denied', 'unavailable', 'timeout']) expect(ok('geo.deny', { requestId: REQ, reason })).toBe(true);
    for (const reason of ['', 'DENIED', 'error', 3]) expect(ok('geo.deny', { requestId: REQ, reason }), String(reason)).toBe(false);
    expect(ok('geo.deny', { requestId: REQ })).toBe(false);
  });

  describe('geo.grant', () => {
    it('plaintext: the ranges of the hub, altitude optional', () => {
      expect(ok('geo.grant', { requestId: REQ, position: POS })).toBe(true);
      expect(ok('geo.grant', { requestId: REQ, position: { ...POS, altitude: -12.5 } })).toBe(true);
      expect(ok('geo.grant', { requestId: REQ, position: { lat: 90, lon: -180, accuracy: 100000, timestamp: 0 } })).toBe(true);
      for (const bad of [
        { ...POS, lat: 90.0001 },
        { ...POS, lat: -91 },
        { ...POS, lon: 180.5 },
        { ...POS, accuracy: -1 },
        { ...POS, accuracy: 100001 },
        { ...POS, timestamp: -1 },
        { ...POS, timestamp: 1.5 },
        { ...POS, altitude: 'high' },
        { ...POS, lat: '45.5' },
        { lat: 1, lon: 1, accuracy: 1 },
      ]) {
        expect(ok('geo.grant', { requestId: REQ, position: bad }), JSON.stringify(bad)).toBe(false);
      }
    });

    it('sealed: a wrapper of the right shape passes (the codec opens it), a malformed one does not', () => {
      expect(ok('geo.grant', { requestId: REQ, position: SEALED })).toBe(true);
      expect(ok('geo.grant', { requestId: REQ, position: { ...SEALED, enc: 'A128GCM' } })).toBe(false);
      expect(ok('geo.grant', { requestId: REQ, position: { ...SEALED, iv: 'short' } })).toBe(false);
      expect(ok('geo.grant', { requestId: REQ, position: { ...SEALED, ct: 'y' } })).toBe(false);
    });

    it('the request id is plaintext and must be a UUIDv7; the position is required', () => {
      expect(ok('geo.grant', { requestId: 'nope', position: POS })).toBe(false);
      expect(ok('geo.grant', { requestId: REQ })).toBe(false);
    });
  });
});

describe('sanitizeGeoPosition', () => {
  it('keeps only the declared members, and refuses what breaks a range', () => {
    expect(sanitizeGeoPosition({ ...POS, altitude: 3, extra: 'x' })).toEqual({ ...POS, altitude: 3 });
    expect(sanitizeGeoPosition({ ...POS, lat: 100 })).toBeNull();
    expect(sanitizeGeoPosition(SEALED)).toBeNull();
    expect(sanitizeGeoPosition(null)).toBeNull();
    expect(sanitizeGeoPosition('45.5,9.1')).toBeNull();
  });
});

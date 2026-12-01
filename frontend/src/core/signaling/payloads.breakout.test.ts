/** Validation of the breakout.* frames on the receiving side (P5-T11): the migration and the panel consume them, so they are checked in full. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeFrame } from './codec';
import { ackCheckFor, S2C_PAYLOAD_CHECKS, SHAPE_ONLY_TYPES, validationLevel } from './payloads';
import type { S2CMessageType } from './protocol.gen';

const GOLDEN = join(import.meta.dirname, '../../../../backend/internal/protocol/testdata/golden/s2c');
const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const SUB = 'progetto-alpha~b2-0123456789ab';
const types: S2CMessageType[] = ['breakout.move', 'breakout.help', 'breakout.ticket', 'breakout.message', 'breakout.warning'];

const golden = (type: string, name: string): string => readFileSync(join(GOLDEN, type, `${name}.json`), 'utf8');
const ok = (type: string, payload: unknown): boolean => decodeFrame(JSON.stringify({ id: ID, type, roomId: 'progetto-alpha', payload, timestamp: 1 })).ok;
const order = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ roomId: SUB, roomName: 'Room 2', isMain: false, reason: 'host', ticket: 'a.b.c', expiresAt: 1_800_000_000_000, ...over });

describe('breakout.* pushes are validated in full', () => {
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

  it('breakout.move: a room of the family, a known reason, a ticket and a time', () => {
    expect(ok('breakout.move', order())).toBe(true);
    expect(ok('breakout.move', order({ roomId: 'progetto-alpha', roomName: 'progetto-alpha', isMain: true, reason: 'closed' }))).toBe(true);
    for (const reason of ['host', 'self', 'closed', 'timeout', 'idle']) expect(ok('breakout.move', order({ reason })), reason).toBe(true);
    for (const bad of [{ roomId: 'no spaces allowed' }, { roomId: 7 }, { reason: 'because' }, { ticket: '' }, { ticket: 'x'.repeat(2049) }, { expiresAt: -1 }, { expiresAt: '1' }, { isMain: 'no' }, { roomName: '' }]) {
      expect(ok('breakout.move', order(bad)), JSON.stringify(bad)).toBe(false);
    }
  });

  it('breakout.move: the check names the field and never repeats the ticket', () => {
    const check = S2C_PAYLOAD_CHECKS['breakout.move'];
    expect(check?.(order({ reason: 'because' }), '/payload')).toBe('/payload/reason');
    expect(check?.(order({ expiresAt: 'secret.jwt.value' }), '/payload')).not.toContain('secret');
  });

  it('breakout.ticket, .message, .help and .warning', () => {
    expect(ok('breakout.ticket', { roomId: SUB, ticket: 'a.b.c', expiresAt: 1 })).toBe(true);
    expect(ok('breakout.ticket', { roomId: SUB, ticket: '', expiresAt: 1 })).toBe(false);
    expect(ok('breakout.message', { message: 'Back at 15:00', fromName: 'Ada', fromPeerId: PEER })).toBe(true);
    expect(ok('breakout.message', { message: '', fromName: 'Ada', fromPeerId: PEER })).toBe(false);
    expect(ok('breakout.message', { message: 'x'.repeat(301), fromName: 'Ada', fromPeerId: PEER })).toBe(false);
    expect(ok('breakout.message', { message: 'hi', fromName: 'Ada', fromPeerId: 'nobody' })).toBe(false);
    expect(ok('breakout.help', { roomIndex: 0, roomName: 'Room 1', peerName: 'Bo' })).toBe(true);
    expect(ok('breakout.help', { roomIndex: 20, roomName: 'Room 1', peerName: 'Bo' })).toBe(false);
    expect(ok('breakout.help', { roomIndex: -1, roomName: 'Room 1', peerName: 'Bo' })).toBe(false);
    expect(ok('breakout.warning', { endsAt: 5, remainingMs: 60000 })).toBe(true);
    expect(ok('breakout.warning', { endsAt: 5 })).toBe(false);
    expect(ok('breakout.warning', { endsAt: 5, remainingMs: -1 })).toBe(false);
  });
});

describe('breakout.* acknowledgements are typed', () => {
  it('open, move, broadcast and help results are checked', () => {
    const open = ackCheckFor('breakout.open');
    expect(open?.({ sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }] }, '/r')).toBeNull();
    expect(open?.({ sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }], skipped: [PEER] }, '/r')).toBeNull();
    expect(open?.({ sessionId: 's1', rooms: [] }, '/r')).not.toBeNull();
    expect(open?.({ sessionId: 's1', rooms: [{ index: 20, name: 'x' }] }, '/r')).not.toBeNull();
    expect(ackCheckFor('breakout.move')?.({ moved: false }, '/r')).toBeNull();
    expect(ackCheckFor('breakout.move')?.({ moved: 'no' }, '/r')).not.toBeNull();
    expect(ackCheckFor('breakout.broadcast')?.({ delivered: 3 }, '/r')).toBeNull();
    expect(ackCheckFor('breakout.broadcast')?.({ delivered: -1 }, '/r')).not.toBeNull();
    expect(ackCheckFor('breakout.help')?.({ pending: true }, '/r')).toBeNull();
    expect(ackCheckFor('breakout.help')?.({}, '/r')).not.toBeNull();
  });
});

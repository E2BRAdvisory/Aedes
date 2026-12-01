import { describe, expect, it } from 'vitest';

import { decideJoinFrame, type GateDecision, type GateInput, type JoinFrameType } from './joinGate';

const base: GateInput = { type: 'room.joined', ack: 'none', room: 'R', confirmed: null, pending: null, later: false, done: false };
const row = (n: number, over: Partial<GateInput>, expected: GateDecision['action'], leave?: string): [number, GateInput, GateDecision['action'], string | undefined] => [
  n,
  { ...base, ...over },
  expected,
  leave,
];
const three: JoinFrameType[] = ['room.joined', 'lobby.waiting', 'room.denied'];
const conf = { roomId: 'C', phase: 'joined' as const };
const lobby = { roomId: 'C', phase: 'lobby' as const };

// one entry per row of the table in joinGate.ts
const ROWS = [
  ...three.map((type) => row(1, { type, ack: 'pending', confirmed: conf, pending: { roomId: 'X' } }, 'accept')),
  row(2, { type: 'room.denied', ack: 'cancelled' }, 'discard'),
  row(3, { type: 'room.denied', ack: 'unknown' }, 'discard'),
  row(4, { ack: 'cancelled', room: undefined }, 'discard'),
  row(5, { ack: 'cancelled', confirmed: { roomId: 'R', phase: 'joined' } }, 'discard'),
  row(5, { ack: 'cancelled', pending: { roomId: 'R' } }, 'discard'),
  row(6, { ack: 'cancelled', later: true }, 'discard'),
  row(7, { ack: 'cancelled', done: true }, 'discard'),
  row(8, { ack: 'cancelled', confirmed: conf, pending: { roomId: 'P' } }, 'discard+leave', 'R'),
  row(8, { type: 'lobby.waiting', ack: 'cancelled' }, 'discard+leave', 'R'),
  row(9, { ack: 'unknown', room: undefined }, 'discard'),
  row(10, { ack: 'unknown', confirmed: { roomId: 'R', phase: 'joined' } }, 'discard'),
  row(10, { ack: 'unknown', pending: { roomId: 'R' } }, 'discard'),
  row(11, { ack: 'unknown', done: true }, 'discard'),
  row(12, { ack: 'unknown', later: true }, 'discard+leave', 'R'), // `later` only matters for a cancelled id
  row(12, { ack: 'unknown', confirmed: conf }, 'discard+leave', 'R'),
  row(13, { confirmed: conf, room: undefined, type: 'lobby.waiting' }, 'accept'),
  row(13, { confirmed: { roomId: 'R', phase: 'joined' } }, 'accept'),
  row(14, { confirmed: conf }, 'discard'),
  row(14, { confirmed: conf, pending: { roomId: 'P' } }, 'discard'),
  // P5-T11: a resume in the middle of a breakout hop (the push names the room of our pending join)
  row(14, { confirmed: conf, pending: { roomId: 'R' } }, 'adopt-pending'),
  row(14, { type: 'lobby.waiting', confirmed: conf, pending: { roomId: 'R' } }, 'adopt-pending'),
  row(16, { type: 'room.denied', confirmed: conf, pending: { roomId: 'R' } }, 'discard'),
  row(15, { type: 'room.denied', confirmed: lobby, room: undefined }, 'accept'),
  row(15, { type: 'room.denied', confirmed: { roomId: 'R', phase: 'lobby' } }, 'accept'),
  row(16, { type: 'room.denied', confirmed: conf, room: undefined }, 'discard'),
  row(16, { type: 'room.denied', confirmed: lobby }, 'discard'),
  row(17, { type: 'room.denied' }, 'discard'),
  row(18, { room: undefined }, 'discard'),
  row(18, { type: 'lobby.waiting', room: undefined, pending: { roomId: 'R' } }, 'discard'),
  row(19, { pending: { roomId: 'R' } }, 'adopt-pending'),
  row(19, { type: 'lobby.waiting', pending: { roomId: 'R' } }, 'adopt-pending'),
  row(20, { done: true }, 'discard'),
  row(20, { done: true, pending: { roomId: 'P' } }, 'discard'),
  row(21, {}, 'discard+leave', 'R'),
  row(21, { pending: { roomId: 'P' } }, 'discard+leave', 'R'),
  row(21, { type: 'lobby.waiting' }, 'discard+leave', 'R'),
];

describe('decideJoinFrame: one case per row of the table', () => {
  it.each(ROWS)('row %i: %j', (_n, input, action, leaveRoom) => {
    const d = decideJoinFrame(input);
    expect(d.action).toBe(action);
    if (d.action === 'discard+leave') expect(d.room).toBe(leaveRoom);
  });

  it('every row number 1..21 is exercised', () => {
    expect(new Set(ROWS.map((r) => r[0])).size).toBe(21);
  });

  it('is total and safe over the whole input space: never leaves a room we are in or are joining, never leaves on a denial', () => {
    const rooms: (string | undefined)[] = ['R', 'C', 'P', undefined];
    const acks = ['pending', 'cancelled', 'unknown', 'none'] as const;
    const confirmeds: GateInput['confirmed'][] = [null, conf, lobby, { roomId: 'R', phase: 'joined' }];
    const pendings: GateInput['pending'][] = [null, { roomId: 'P' }, { roomId: 'R' }];
    let n = 0;
    for (const type of three)
      for (const ack of acks)
        for (const room of rooms)
          for (const confirmed of confirmeds)
            for (const pending of pendings)
              for (const later of [false, true])
                for (const done of [false, true]) {
                  const d = decideJoinFrame({ type, ack, room, confirmed, pending, later, done });
                  n++;
                  if (d.action === 'discard+leave') {
                    expect(type).not.toBe('room.denied');
                    expect(d.room).not.toBe(confirmed?.roomId);
                    expect(d.room).not.toBe(pending?.roomId);
                    expect(done).toBe(false);
                  }
                  if (ack === 'pending') expect(d.action).toBe('accept');
                  if (d.action === 'adopt-pending') expect(pending?.roomId).toBe(room);
                }
    expect(n).toBe(3 * 4 * 4 * 4 * 3 * 2 * 2);
  });
});

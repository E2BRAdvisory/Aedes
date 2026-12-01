/**
 * Decision table of the gate that every `room.joined`, `lobby.waiting` and `room.denied` passes BEFORE it settles a
 * request or reaches the bus (pure function, so that the whole table is tested row by row).
 *
 * Notation. `ack`: how `ackOf` relates to our joins: `pending` = the join we are waiting for, `cancelled` = a join the
 * user cancelled (leave, close, kick, replaced by a newer one), `unknown` = any other id (also a cancelled entry that was
 * evicted from the bounded memory), `none` = no `ackOf` (resume push, lobby admission). `confirmed` = the room or lobby
 * the server confirmed to us. `R` = the room named by the frame (`payload.roomId`, else the envelope `roomId`).
 * `later` = a `room.join` to R was sent after the cancellation. `done` = a repairing `room.leave` for R was already sent
 * on this connection (it is sent once).
 *
 * | #  | ack       | type                    | confirmed  | pending     | R                      | action                          |
 * |----|-----------|-------------------------|------------|-------------|------------------------|---------------------------------|
 * | 1  | pending   | any of the three        | any        | (the match) | any                    | accept                          |
 * | 2  | cancelled | room.denied             | any        | any         | any                    | discard                         |
 * | 3  | unknown   | room.denied             | any        | any         | any                    | discard                         |
 * | 4  | cancelled | joined / waiting        | any        | any         | missing                | discard                         |
 * | 5  | cancelled | joined / waiting        | any        | any         | = confirmed or pending | discard (that room is ours now) |
 * | 6  | cancelled | joined / waiting        | any        | any         | other, `later`         | discard (a newer join owns it)  |
 * | 7  | cancelled | joined / waiting        | any        | any         | other, `done`          | discard                         |
 * | 8  | cancelled | joined / waiting        | any        | any         | other, not later/done  | discard + room.leave(R)         |
 * | 9  | unknown   | joined / waiting        | any        | any         | missing                | discard                         |
 * | 10 | unknown   | joined / waiting        | any        | any         | = confirmed or pending | discard                         |
 * | 11 | unknown   | joined / waiting        | any        | any         | other, `done`          | discard                         |
 * | 12 | unknown   | joined / waiting        | any        | any         | other, not done        | discard + room.leave(R)         |
 * | 13 | none      | joined / waiting        | present    | any         | missing or = confirmed | accept                          |
 * | 14 | none      | joined / waiting        | present    | other/none  | other                  | discard                         |
 * | 14b| none      | joined / waiting        | present    | = R         | other than confirmed   | adopt the pending (resume push) |
 * | 15 | none      | room.denied             | lobby      | any         | missing or = confirmed | accept                          |
 * | 16 | none      | room.denied             | other      | any         | any                    | discard                         |
 * | 17 | none      | room.denied             | absent     | any         | any                    | discard                         |
 * | 18 | none      | joined / waiting        | absent     | any         | missing                | discard                         |
 * | 19 | none      | joined / waiting        | absent     | = R         | R                      | adopt the pending (resume push) |
 * | 20 | none      | joined / waiting        | absent     | other/none  | R, `done`              | discard                         |
 * | 21 | none      | joined / waiting        | absent     | other/none  | R, not done            | discard + room.leave(R)         |
 *
 * Rows 8, 12 and 21 exist because the server may have put us in a room we do not know about (a join the user cancelled
 * meanwhile, a cold resume after a crash): the client does not enter by itself, so it leaves, once, and emits nothing.
 * Row 14b is a resume in the middle of a move (a breakout hop, P5-T11): the server had already committed the transfer, so its push
 * names the room of our pending join, not the confirmed one; it answers the pending join (without it the client would keep the old
 * room for a session that already lives in the new one). Row 19 is the cold resume with the application's own join already pending for that very room: the push is the
 * answer to the pending join (the stores need its snapshot), the pending request is settled with it.
 */

export type JoinFrameType = 'room.joined' | 'lobby.waiting' | 'room.denied';
export type AckRelation = 'pending' | 'cancelled' | 'unknown' | 'none';

export interface GateInput {
  type: JoinFrameType;
  ack: AckRelation;
  room: string | undefined;
  confirmed: { roomId: string; phase: 'lobby' | 'joined' } | null;
  pending: { roomId: string } | null;
  later: boolean;
  done: boolean;
}

export type GateDecision =
  | { action: 'accept' }
  | { action: 'adopt-pending' }
  | { action: 'discard' }
  | { action: 'discard+leave'; room: string };

const DISCARD: GateDecision = { action: 'discard' };

export function decideJoinFrame(i: GateInput): GateDecision {
  if (i.ack === 'pending') return { action: 'accept' };
  const isDenied = i.type === 'room.denied';
  if (i.ack === 'cancelled' || i.ack === 'unknown') {
    if (isDenied || i.room === undefined) return DISCARD;
    if (i.room === i.confirmed?.roomId || i.room === i.pending?.roomId) return DISCARD;
    if ((i.ack === 'cancelled' && i.later) || i.done) return DISCARD;
    return { action: 'discard+leave', room: i.room };
  }
  // no ackOf
  if (i.confirmed) {
    if (isDenied) return i.confirmed.phase === 'lobby' && (i.room === undefined || i.room === i.confirmed.roomId) ? { action: 'accept' } : DISCARD;
    if (i.room === undefined || i.room === i.confirmed.roomId) return { action: 'accept' };
    return i.pending?.roomId === i.room ? { action: 'adopt-pending' } : DISCARD;
  }
  if (isDenied || i.room === undefined) return DISCARD;
  if (i.pending?.roomId === i.room) return { action: 'adopt-pending' };
  return i.done ? DISCARD : { action: 'discard+leave', room: i.room };
}

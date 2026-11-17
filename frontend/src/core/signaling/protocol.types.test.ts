import { describe, expect, it } from 'vitest';

import type { ClientToServer, ServerToClient } from './protocol.gen';

// The switches below are checked by `yarn typecheck`: each case narrows the payload by the discriminant,
// and the `never` default fails to compile when a type is added to the registry without a case here.
function describeClient(msg: ClientToServer): string {
  switch (msg.type) {
    case 'poll.vote':
      return `${msg.payload.pollId}:${String(msg.payload.option)}`;
    case 'room.lock':
      return msg.payload.password;
    case 'breakout.move':
      return String(msg.payload.roomIndex);
    default:
      return msg.type;
  }
}

function describeServer(msg: ServerToClient): string {
  switch (msg.type) {
    case 'poll.update':
      return msg.payload.poll.question;
    case 'breakout.move':
      return msg.payload.roomName;
    case 'ack':
      return String(msg.payload.ok);
    default:
      return msg.type;
  }
}

describe('discriminated unions of protocol.gen', () => {
  it('narrow the payload by type', () => {
    const base = { id: 'x', timestamp: 1 };
    expect(describeClient({ ...base, type: 'poll.vote', payload: { pollId: 'p', option: 2 } })).toBe('p:2');
    expect(describeServer({ ...base, type: 'ack', payload: { ok: true } })).toBe('true');
  });
});

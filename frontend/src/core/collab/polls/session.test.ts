import { describe, expect, it } from 'vitest';

import { SignalingRequestError } from '../../signaling/ack';
import type { PollView } from '../../signaling/protocol.gen';
import { PollsController, type PollsEnv } from './session';
import { DEFAULT_POLL_LIMITS } from './rules';

const ID = '0190a5c2-7e00-7000-8000-00000000a001';

const view = (over: Partial<PollView> = {}): PollView => ({
  id: ID,
  question: 'q',
  anonymous: false,
  open: true,
  createdAt: 1,
  creatorName: 'c',
  isMine: false,
  myVote: -1,
  totalVotes: 0,
  options: [
    { text: 'a', votes: 0 },
    { text: 'b', votes: 0 },
  ],
  ...over,
});

interface Sent {
  type: string;
  payload: unknown;
}

class FakeClient {
  readonly sent: Sent[] = [];
  fail: Error | null = null;
  result: unknown = undefined;
  gate: Promise<void> | null = null;
  request = async (type: string, payload: unknown): Promise<{ kind: 'ack'; result: unknown }> => {
    this.sent.push({ type, payload });
    if (this.gate !== null) await this.gate;
    if (this.fail !== null) throw this.fail;
    return { kind: 'ack', result: this.result };
  };
}

function setup(polls: PollView[] = [view()], limits = DEFAULT_POLL_LIMITS) {
  const client = new FakeClient();
  const room = { polls };
  const env: PollsEnv = { poll: (id) => room.polls.find((p) => p.id === id), count: () => room.polls.length, limits: () => limits };
  const controller = new PollsController({ client: client as never, env });
  return { client, room, controller };
}

describe('PollsController.create', () => {
  it('sends the cleaned payload and resolves with the poll id of the ack', async () => {
    const { client, controller } = setup([]);
    client.result = { pollId: ID };
    const out = await controller.create({ question: ' Lunch? ', options: ['Pizza', 'pizza', 'Pasta', ''], anonymous: true });
    expect(out).toEqual({ ok: true, pollId: ID });
    expect(client.sent).toEqual([{ type: 'poll.create', payload: { question: 'Lunch?', options: ['Pizza', 'Pasta'], anonymous: true } }]);
  });

  it('an ack without a result is still a success', async () => {
    const { controller } = setup([]);
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: true, pollId: null });
  });

  it('a draft the hub would refuse is not sent: same code, with the analysis for the form', async () => {
    const { client, controller } = setup([]);
    const dup = await controller.create({ question: 'Q', options: ['a', 'A'], anonymous: false });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe('poll.invalid_options');
      expect(dup.analysis?.options[1]?.issue).toBe('duplicate');
    }
    expect(await controller.create({ question: '  ', options: ['a', 'b'], anonymous: false })).toMatchObject({ ok: false, code: 'poll.question_required' });
    expect(client.sent).toEqual([]);
  });

  it('a room that already holds its maximum is refused without a request', async () => {
    const full = Array.from({ length: 20 }, (_, i) => view({ id: `${ID.slice(0, -2)}${String(i).padStart(2, '0')}` }));
    const { client, controller } = setup(full);
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'poll.limit_reached' });
    expect(client.sent).toEqual([]);
  });

  it('uses the limit the server announced', async () => {
    const { client, controller } = setup([view()], { perRoom: 1, options: 10 });
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'poll.limit_reached' });
    expect(client.sent).toEqual([]);
  });

  it('a refusal of the hub comes back as its code (poll.limit_reached when another client got there first)', async () => {
    const { client, controller } = setup([]);
    client.fail = new SignalingRequestError('poll.limit_reached', 'full');
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'poll.limit_reached' });
  });

  it('a request that fails for another reason (connection) is client.disconnected', async () => {
    const { client, controller } = setup([]);
    client.fail = new Error('socket closed');
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'client.disconnected' });
  });
});

describe('PollsController.vote', () => {
  it('casts a vote for the option and retracts with -1', async () => {
    const { client, controller } = setup();
    expect(await controller.vote(ID, 1)).toEqual({ ok: true });
    expect(await controller.vote(ID, -1)).toEqual({ ok: true });
    expect(client.sent).toEqual([
      { type: 'poll.vote', payload: { pollId: ID, option: 1 } },
      { type: 'poll.vote', payload: { pollId: ID, option: -1 } },
    ]);
  });

  it('refuses without a request: unknown poll (deleted while the user was voting), closed poll, option out of range', async () => {
    const { client, room, controller } = setup([view({ open: false })]);
    expect(await controller.vote(ID, 0)).toEqual({ ok: false, code: 'poll.closed' });
    room.polls = [view()];
    expect(await controller.vote(ID, 2)).toEqual({ ok: false, code: 'poll.invalid_option' });
    expect(await controller.vote(ID, -2)).toEqual({ ok: false, code: 'poll.invalid_option' });
    expect(await controller.vote(ID, 1.5)).toEqual({ ok: false, code: 'poll.invalid_option' });
    room.polls = [];
    expect(await controller.vote(ID, 0)).toEqual({ ok: false, code: 'poll.not_found' });
    expect(client.sent).toEqual([]);
  });

  it('a poll deleted WHILE the vote is in flight: the hub answers poll.not_found and that is the outcome', async () => {
    const { client, room, controller } = setup();
    let release: () => void = () => undefined;
    client.gate = new Promise<void>((r) => {
      release = r;
    });
    client.fail = new SignalingRequestError('poll.not_found', 'gone');
    const pending = controller.vote(ID, 0);
    room.polls = []; // the poll.deleted push arrived
    release();
    expect(await pending).toEqual({ ok: false, code: 'poll.not_found' });
  });

  it('carries the code of the hub (closed by the creator a moment before)', async () => {
    const { client, controller } = setup();
    client.fail = new SignalingRequestError('poll.closed', 'closed');
    expect(await controller.vote(ID, 0)).toEqual({ ok: false, code: 'poll.closed' });
  });
});

describe('PollsController.close / remove', () => {
  it('send the command for a poll the room view holds', async () => {
    const { client, controller } = setup();
    expect(await controller.close(ID)).toEqual({ ok: true });
    expect(await controller.remove(ID)).toEqual({ ok: true });
    expect(client.sent).toEqual([
      { type: 'poll.close', payload: { pollId: ID } },
      { type: 'poll.delete', payload: { pollId: ID } },
    ]);
  });

  it('an unknown poll is poll.not_found without a request; a refusal of the hub (auth.forbidden) is passed on', async () => {
    const { client, room, controller } = setup();
    client.fail = new SignalingRequestError('auth.forbidden', 'no');
    expect(await controller.close(ID)).toEqual({ ok: false, code: 'auth.forbidden' });
    room.polls = [];
    client.sent.length = 0;
    expect(await controller.close(ID)).toEqual({ ok: false, code: 'poll.not_found' });
    expect(await controller.remove(ID)).toEqual({ ok: false, code: 'poll.not_found' });
    expect(client.sent).toEqual([]);
  });
});

describe('PollsController.dispose', () => {
  it('refuses every later command with client.disconnected, sending nothing', async () => {
    const { client, controller } = setup();
    controller.dispose();
    controller.dispose();
    expect(await controller.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await controller.vote(ID, 0)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await controller.close(ID)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await controller.remove(ID)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(client.sent).toEqual([]);
  });
});

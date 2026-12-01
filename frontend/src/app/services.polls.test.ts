// P5-T10: the poll commands of the room visit (inert default, the limits and the room view they read, the hub order push-before-ack, lifetime).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { SignalingRequestError } from '../core/signaling/ack';
import { bindStores } from '../store/bindings';
import { collabStore } from '../store/collabStore';
import { roomStore } from '../store/roomStore';
import { poll as pollFixture, srv, welcome } from '../store/testing';
import { analyzePollDraft, buildPolls, getPollLimits, getPolls, pollLimitsOf, setPolls } from './services';

const ID = '0190a5c2-7e00-7000-8000-00000000a001';

type Request = (type: string, payload: unknown, options?: unknown) => Promise<unknown>;

let bus: EventBus;
let unbind: () => void;

function rig(through?: Request) {
  const request = vi.fn<Request>(through ?? (() => Promise.resolve({ kind: 'ack', result: undefined })));
  const handle = buildPolls({ client: { request } as never });
  return { request, handle };
}

const view = (over = {}) => ({ ...pollFixture(ID), ...over });

beforeEach(() => {
  bus = createEventBus({
    onListenerError: (_t, e) => {
      throw e;
    },
  });
  unbind = bindStores(bus);
  roomStore.setState({ serverInfo: null });
});
afterEach(() => {
  unbind();
  collabStore.getState().reset();
  roomStore.setState({ serverInfo: null });
  setPolls(null);
});

describe('polls facade (P5-T10)', () => {
  it('is inert until the wiring registers the commands: every command is refused with client.disconnected', async () => {
    const p = getPolls();
    expect(p.active).toBe(false);
    const refused = { ok: false, code: 'client.disconnected' };
    expect(await p.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual(refused);
    expect(await p.vote(ID, 0)).toEqual(refused);
    expect(await p.close(ID)).toEqual(refused);
    expect(await p.remove(ID)).toEqual(refused);
  });

  it('setPolls returns the previous commands and null restores the inert ones', () => {
    const { handle } = rig();
    expect(setPolls(handle.api).active).toBe(false);
    expect(getPolls()).toBe(handle.api);
    expect(setPolls(null)).toBe(handle.api);
    expect(getPolls().active).toBe(false);
  });

  it('exposes the hub rules for the form and the limits parser', () => {
    expect(analyzePollDraft('Q', ['a', 'A']).options[1]?.issue).toBe('duplicate');
    expect(pollLimitsOf({ pollMaxPerRoom: 3 }).perRoom).toBe(3);
  });
});

describe('buildPolls', () => {
  it('create sends poll.create with the cleaned draft and resolves with the id of the ack', async () => {
    const { request, handle } = rig(() => Promise.resolve({ kind: 'ack', result: { pollId: ID } }));
    expect(await handle.api.create({ question: ' Q ', options: ['a', 'A', 'b'], anonymous: true })).toEqual({ ok: true, pollId: ID });
    expect(request).toHaveBeenCalledWith('poll.create', { question: 'Q', options: ['a', 'b'], anonymous: true });
  });

  it('the limits are the ones of session.welcome (the constants before it), read when the command runs', async () => {
    expect(getPollLimits()).toEqual({ perRoom: 20, options: 10 });
    const { request, handle } = rig();
    collabStore.getState().setPolls([view()]);
    const w = welcome();
    roomStore.setState({ serverInfo: { features: w.features, limits: { ...w.limits, pollMaxPerRoom: 1, pollMaxOptions: 3 }, server: w.server, identity: w.identity } });
    expect(getPollLimits()).toEqual({ perRoom: 1, options: 3 });
    expect(await handle.api.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'poll.limit_reached' });
    expect(request).not.toHaveBeenCalled();
  });

  it('votes are checked against the room view: a poll that is not in it (deleted a moment ago) is poll.not_found, a closed one poll.closed, with no request', async () => {
    const { request, handle } = rig();
    expect(await handle.api.vote(ID, 0)).toEqual({ ok: false, code: 'poll.not_found' });
    collabStore.getState().setPolls([view({ open: false })]);
    expect(await handle.api.vote(ID, 0)).toEqual({ ok: false, code: 'poll.closed' });
    expect(request).not.toHaveBeenCalled();
  });

  it('the hub answers a command with the push FIRST and the ack after: when the promise resolves the room view already shows the vote', async () => {
    collabStore.getState().setPolls([view()]);
    const { request, handle } = rig(() => {
      bus.emit('poll.update', srv('poll.update', { poll: view({ myVote: 1, totalVotes: 1, options: [{ text: 'a', votes: 0 }, { text: 'b', votes: 1 }] }) }));
      return Promise.resolve({ kind: 'ack', result: undefined });
    });
    expect(await handle.api.vote(ID, 1)).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith('poll.vote', { pollId: ID, option: 1 });
    expect(collabStore.getState().polls[0]).toMatchObject({ myVote: 1, totalVotes: 1 });
  });

  it('close and delete are requests; poll.deleted removes the poll from the room view', async () => {
    collabStore.getState().setPolls([view()]);
    const { request, handle } = rig((type) => {
      if (type === 'poll.delete') bus.emit('poll.deleted', srv('poll.deleted', { pollId: ID, deletedBy: 'me' }));
      return Promise.resolve({ kind: 'ack', result: undefined });
    });
    expect(await handle.api.close(ID)).toEqual({ ok: true });
    expect(collabStore.getState().polls).toHaveLength(1);
    expect(await handle.api.remove(ID)).toEqual({ ok: true });
    expect(request.mock.calls.map((c) => c[0])).toEqual(['poll.close', 'poll.delete']);
    expect(collabStore.getState().polls).toEqual([]);
  });

  it('a refusal comes back as its code; any other failure is client.disconnected', async () => {
    collabStore.getState().setPolls([view()]);
    const refusing = rig(() => Promise.reject(new SignalingRequestError('auth.forbidden', 'no')));
    expect(await refusing.handle.api.close(ID)).toEqual({ ok: false, code: 'auth.forbidden' });
    const broken = rig(() => Promise.reject(new TypeError('boom')));
    expect(await broken.handle.api.close(ID)).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('dispose is idempotent and stops the commands: nothing more is sent', async () => {
    collabStore.getState().setPolls([view()]);
    const { request, handle } = rig();
    handle.dispose();
    handle.dispose();
    expect(await handle.api.vote(ID, 0)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await handle.api.create({ question: 'Q', options: ['a', 'b'], anonymous: false })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(request).not.toHaveBeenCalled();
  });
});

/**
 * Commands of the polls (02 section 5.15): `poll.create`, `poll.vote` (-1 retracts), `poll.close`, `poll.delete`.
 *
 * Nothing is written to a store here: the hub answers every command with a `poll.update` / `poll.deleted` push to everybody, the
 * sender included, BEFORE the ack (02 section 3.6), and `bindStores` folds those pushes into `collabStore.polls`. A command resolves to an
 * outcome: `ok`, or a stable error code (the hub's or a `client.*` one) that the UI turns into text. It never rejects.
 *
 * Checks that need no network are made here and the request is not sent: a poll that is not in the room view any more
 * (`poll.not_found`: deleted while the user was about to vote), a closed poll (`poll.closed`), an option out of range
 * (`poll.invalid_option`), a draft the hub would refuse (`preparePoll`), a room already holding its maximum (`poll.limit_reached`).
 * The hub repeats every check; this is only so that the answer is immediate and exact.
 */
import type { PollView } from '../../signaling/protocol.gen';
import { PollOptionsMax, PollRetractVote } from '../../signaling/protocol.gen';
import type { SignalingClient } from '../../signaling/SignalingClient';
import { SignalingRequestError } from '../../signaling/ack';
import { preparePoll, type DraftAnalysis, type PollLimits } from './rules';

export type PollOutcome = { ok: true } | { ok: false; code: string };
export type PollCreateOutcome = { ok: true; pollId: string | null } | { ok: false; code: string; analysis?: DraftAnalysis };

export interface PollDraft {
  question: string;
  options: readonly string[];
  anonymous: boolean;
}

export interface PollsEnv {
  /** The poll as the room view holds it now. */
  poll(id: string): PollView | undefined;
  /** How many polls the room view holds. */
  count(): number;
  limits(): PollLimits;
}

export interface PollsOptions {
  client: Pick<SignalingClient, 'request'>;
  env: PollsEnv;
}

const DISCONNECTED = 'client.disconnected';

export class PollsController {
  private readonly client: PollsOptions['client'];
  private readonly env: PollsEnv;
  private disposed = false;

  constructor(options: PollsOptions) {
    this.client = options.client;
    this.env = options.env;
  }

  async create(draft: PollDraft): Promise<PollCreateOutcome> {
    if (this.disposed) return { ok: false, code: DISCONNECTED };
    const limits = this.env.limits();
    const prepared = preparePoll(draft.question, draft.options, draft.anonymous, limits);
    if (!prepared.ok) return { ok: false, code: prepared.code, analysis: prepared.analysis };
    if (this.env.count() >= limits.perRoom) return { ok: false, code: 'poll.limit_reached' };
    try {
      const response = await this.client.request('poll.create', prepared.payload);
      const result = response.kind === 'ack' ? response.result : undefined;
      return { ok: true, pollId: result?.pollId ?? null };
    } catch (err) {
      return { ok: false, code: codeOf(err) };
    }
  }

  /** `option` is the index of the option, or -1 to retract the vote. Voting for the option already held is the caller's call (it retracts). */
  vote(pollId: string, option: number): Promise<PollOutcome> {
    if (this.disposed) return Promise.resolve({ ok: false, code: DISCONNECTED });
    if (!Number.isInteger(option) || option < PollRetractVote || option > PollOptionsMax - 1) return Promise.resolve({ ok: false, code: 'poll.invalid_option' });
    const poll = this.env.poll(pollId);
    if (poll === undefined) return Promise.resolve({ ok: false, code: 'poll.not_found' });
    if (!poll.open) return Promise.resolve({ ok: false, code: 'poll.closed' });
    if (option >= poll.options.length) return Promise.resolve({ ok: false, code: 'poll.invalid_option' });
    return this.send(() => this.client.request('poll.vote', { pollId, option }));
  }

  /** Creator or presenter (the hub decides: anybody else gets `auth.forbidden`). */
  close(pollId: string): Promise<PollOutcome> {
    if (this.disposed) return Promise.resolve({ ok: false, code: DISCONNECTED });
    if (this.env.poll(pollId) === undefined) return Promise.resolve({ ok: false, code: 'poll.not_found' });
    return this.send(() => this.client.request('poll.close', { pollId }));
  }

  /** Creator or presenter. */
  remove(pollId: string): Promise<PollOutcome> {
    if (this.disposed) return Promise.resolve({ ok: false, code: DISCONNECTED });
    if (this.env.poll(pollId) === undefined) return Promise.resolve({ ok: false, code: 'poll.not_found' });
    return this.send(() => this.client.request('poll.delete', { pollId }));
  }

  /** Idempotent. Later commands are refused with `client.disconnected`; an answer still in flight is returned as it comes (nothing is written here). */
  dispose(): void {
    this.disposed = true;
  }

  private async send(call: () => Promise<unknown>): Promise<PollOutcome> {
    try {
      await call();
      return { ok: true };
    } catch (err) {
      return { ok: false, code: codeOf(err) };
    }
  }
}

function codeOf(err: unknown): string {
  return err instanceof SignalingRequestError ? err.code : DISCONNECTED;
}

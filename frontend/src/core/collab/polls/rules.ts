/**
 * Poll rules of the client (02 section 5.15): the same cleaning the hub applies to `poll.create` (`PollCreate.Validate`), run before
 * anything is sent so that a poll the server would refuse never leaves the browser, and so that the form can say WHY while the user types.
 *
 *  - the question is normalised like any text (single line, [02] 2.7), 1..300 code points; empty: `poll.question_required`;
 *  - only the first 20 option entries count; each is normalised (single line, at most 120 code points: longer is rejected, never cut);
 *    empty ones are dropped, and a duplicate is dropped case-insensitively, keeping the first spelling;
 *  - what is left must be 2..10 options (the server announces its own ceiling in `limits.pollMaxOptions`), else `poll.invalid_options`.
 *
 * The hub stays authoritative: this only mirrors it. Pure TypeScript, no React, no network.
 */
import { normalizeText } from '../../signaling/normalize';
import { PollOptionMaxLen, PollOptionsMax, PollOptionsMin, PollQuestionMaxLen, PollRawOptionsMax, PollsPerRoomMax, type PollCreate } from '../../signaling/protocol.gen';

/** The ceilings of the room, from `session.welcome.limits` (the protocol constants until it arrives). */
export interface PollLimits {
  /** Polls the room can hold (`limits.pollMaxPerRoom`). */
  perRoom: number;
  /** Options of one poll (`limits.pollMaxOptions`, never above the protocol's 10). */
  options: number;
}

export const DEFAULT_POLL_LIMITS: PollLimits = { perRoom: PollsPerRoomMax, options: PollOptionsMax };

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

/** Limits from the server announcement; a missing or odd value falls back to the protocol constant. */
export function pollLimitsOf(limits: { pollMaxPerRoom?: number; pollMaxOptions?: number } | null | undefined): PollLimits {
  const perRoom = positive(limits?.pollMaxPerRoom) ? limits.pollMaxPerRoom : DEFAULT_POLL_LIMITS.perRoom;
  const options = positive(limits?.pollMaxOptions) ? Math.min(PollOptionsMax, Math.max(PollOptionsMin, limits.pollMaxOptions)) : DEFAULT_POLL_LIMITS.options;
  return { perRoom, options };
}

const DOTLESS_I = 0x131;
const DOTTED_CAPITAL_I = 0x130;

/**
 * Case-insensitive comparison key, the TypeScript twin of the hub's `foldKey` (Go `unicode.SimpleFold` orbits): every code point goes to its
 * simple case-folding class (upper then lower case, kept only when each step is a single code point, so that "ß" does not become "ss").
 *
 * Two things differ from Go and are handled here or accepted:
 *  - the Turkish dotless i (U+0131) and dotted I (U+0130) have no simple-folding partner in Go's orbits ("kir" and "kır" are different
 *    options for the hub) while JavaScript's case mapping joins U+0131 with i/I: both stay as they are;
 *  - the Unicode tables differ by version (Go's, Node/browser's): letters added later (Unicode 16: Garay, Latin Extended-D) can be folded
 *    here and not by the hub. The client then only ever merges MORE than the hub, never less: it never lets through a duplicate that the hub
 *    would drop, and the hub (authoritative) cleans whatever the client lets through. A comparison of the two over all code points (Go 1.26
 * orbits against Node 24) found exactly these differences and no orbit the client misses. `rules.test.ts` pins the Turkish case and a sample
 * of orbits taken from Go.
 */
export function foldKey(s: string): string {
  let out = '';
  for (const ch of s) {
    const point = ch.codePointAt(0);
    if (point === DOTLESS_I || point === DOTTED_CAPITAL_I) {
      out += ch;
      continue;
    }
    const up = ch.toUpperCase();
    const folded = Array.from(up).length === 1 ? up : ch;
    const low = folded.toLowerCase();
    out += Array.from(low).length === 1 ? low : folded;
  }
  return out;
}

/** Why an option entry does not count: nothing in it, the same as an earlier one, refused by the text rules, or past the 20 entries the hub reads. */
export type OptionIssue = 'empty' | 'duplicate' | 'invalid' | 'ignored';
export type QuestionIssue = 'required' | 'invalid';

export interface OptionAnalysis {
  /** The normalised text; `null` when the entry is refused ('invalid') or ignored. */
  text: string | null;
  issue: OptionIssue | null;
  /** For a duplicate: the index of the entry it repeats. */
  duplicateOf?: number;
}

export interface DraftAnalysis {
  /** The normalised question (`''` when empty), `null` when the text rules refuse it. */
  question: string | null;
  questionIssue: QuestionIssue | null;
  options: OptionAnalysis[];
  /** The cleaned options, in order: what is sent. */
  kept: string[];
  /** The first refusal, as the hub would answer it (`null`: the poll is valid). */
  code: 'poll.question_required' | 'poll.invalid_options' | 'protocol.invalid_payload' | null;
}

/** Runs the hub's cleaning on a draft. The entry-by-entry result drives the form hints; `code` is the verdict. */
export function analyzePollDraft(question: string, entries: readonly string[], limits: PollLimits = DEFAULT_POLL_LIMITS): DraftAnalysis {
  const q = normalizeText(question, { max: PollQuestionMaxLen });
  const questionIssue: QuestionIssue | null = q === null ? 'invalid' : q === '' ? 'required' : null;
  const seen = new Map<string, number>();
  const kept: string[] = [];
  const options = entries.map<OptionAnalysis>((raw, index) => {
    if (index >= PollRawOptionsMax) return { text: null, issue: 'ignored' };
    const text = normalizeText(raw, { max: PollOptionMaxLen });
    if (text === null) return { text: null, issue: 'invalid' };
    if (text === '') return { text, issue: 'empty' };
    const key = foldKey(text);
    const first = seen.get(key);
    if (first !== undefined) return { text, issue: 'duplicate', duplicateOf: first };
    seen.set(key, index);
    kept.push(text);
    return { text, issue: null };
  });
  // the hub reads the question first, then the options in order, then counts them
  const code: DraftAnalysis['code'] =
    questionIssue === 'invalid'
      ? 'protocol.invalid_payload'
      : questionIssue === 'required'
        ? 'poll.question_required'
        : options.some((o) => o.issue === 'invalid')
          ? 'protocol.invalid_payload'
          : kept.length < PollOptionsMin || kept.length > limits.options
            ? 'poll.invalid_options'
            : null;
  return { question: q, questionIssue, options, kept, code };
}

export type PreparedPoll = { ok: true; payload: PollCreate } | { ok: false; code: NonNullable<DraftAnalysis['code']>; analysis: DraftAnalysis };

/** The `poll.create` payload for a draft, or the refusal the hub would give. */
export function preparePoll(question: string, entries: readonly string[], anonymous: boolean, limits: PollLimits = DEFAULT_POLL_LIMITS): PreparedPoll {
  const analysis = analyzePollDraft(question, entries, limits);
  if (analysis.code !== null || analysis.question === null) return { ok: false, code: analysis.code ?? 'protocol.invalid_payload', analysis };
  return { ok: true, payload: { question: analysis.question, options: analysis.kept, anonymous } };
}

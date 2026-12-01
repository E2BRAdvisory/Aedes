import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { PollOptionMaxLen, PollQuestionMaxLen } from '../../signaling/protocol.gen';
import { analyzePollDraft, DEFAULT_POLL_LIMITS, foldKey, pollLimitsOf, preparePoll } from './rules';

const GOLDEN = join(import.meta.dirname, '../../../../../backend/internal/protocol/testdata/golden/c2s/poll.create');
const cp = (n: number): string => String.fromCodePoint(n);

describe('foldKey', () => {
  it('folds case the way the hub does: classes of simple case folding, never a multi-letter expansion', () => {
    expect(foldKey('Yes')).toBe(foldKey('yES'));
    expect(foldKey('Straße')).not.toBe(foldKey('STRASSE'));
    expect(foldKey(cp(0x212a))).toBe(foldKey('k')); // KELVIN SIGN
    expect(foldKey('ΟΔΟΣ')).toBe(foldKey('οδος')); // final sigma folds with the capital
    expect(foldKey('A')).not.toBe(foldKey('B'));
  });

  it('keeps the Turkish dotless i and dotted I apart from i/I, as the hub does (Go simple-folding orbits do not join them)', () => {
    expect(foldKey(cp(0x131))).not.toBe(foldKey('i'));
    expect(foldKey(cp(0x131))).not.toBe(foldKey('I'));
    expect(foldKey(cp(0x130))).not.toBe(foldKey('i'));
    expect(foldKey(cp(0x130))).not.toBe(foldKey('I'));
    expect(foldKey(cp(0x131))).not.toBe(foldKey(cp(0x130)));
    expect(foldKey('kir')).not.toBe(foldKey(`k${cp(0x131)}r`));
    expect(foldKey('KIR')).toBe(foldKey('kir'));
    expect(foldKey(`K${cp(0x131)}R`)).toBe(foldKey(`k${cp(0x131)}r`));
  });

  it('joins what the orbits of Go join (a sample taken from unicode.SimpleFold)', () => {
    const orbits: number[][] = [
      [0x4b, 0x6b, 0x212a], // K k KELVIN SIGN
      [0x53, 0x73, 0x17f], // S s LONG S
      [0xb5, 0x39c, 0x3bc], // MICRO SIGN, MU
      [0x3a3, 0x3c2, 0x3c3], // SIGMA, final sigma
      [0x1c4, 0x1c5, 0x1c6], // DZ with caron: the titlecase digraph
      [0xdf, 0x1e9e], // sharp s and its capital
      [0x398, 0x3b8, 0x3d1, 0x3f4], // THETA forms
      [0x410, 0x430], // Cyrillic A
    ];
    for (const orbit of orbits) {
      const keys = new Set(orbit.map((c) => foldKey(cp(c))));
      expect(keys.size, orbit.map((c) => c.toString(16)).join(',')).toBe(1);
    }
    // and does not join what they keep apart
    expect(foldKey('s')).not.toBe(foldKey(cp(0xdf)));
    expect(foldKey('a')).not.toBe(foldKey(cp(0x430))); // Latin a, Cyrillic a
  });
});

describe('analyzePollDraft: the hub cleaning', () => {
  it('keeps the options in order, drops empty entries and later duplicates (case-insensitive), keeps the first spelling', () => {
    const a = analyzePollDraft(' Lunch? ', ['Pizza', '', '  ', 'pizza', 'PASTA', 'Sushi', 'pasta']);
    expect(a.question).toBe('Lunch?');
    expect(a.kept).toEqual(['Pizza', 'PASTA', 'Sushi']);
    expect(a.options.map((o) => o.issue)).toEqual([null, 'empty', 'empty', 'duplicate', null, null, 'duplicate']);
    expect(a.options[3]?.duplicateOf).toBe(0);
    expect(a.options[6]?.duplicateOf).toBe(4);
    expect(a.code).toBeNull();
  });

  it('a question that is empty after cleaning is poll.question_required (checked before the options)', () => {
    expect(analyzePollDraft(`  ${cp(0x200b)} `, ['a', 'b']).code).toBe('poll.question_required');
    expect(analyzePollDraft('', []).code).toBe('poll.question_required');
  });

  it('the question is a single line: line breaks and control characters are removed', () => {
    expect(analyzePollDraft(`One${cp(10)}two${cp(7)}`, ['a', 'b']).question).toBe('Onetwo');
  });

  it('"kir" and "kır" (dotless i) are two options, as for the hub; "KIR" repeats "kir"', () => {
    const a = analyzePollDraft('Q', ['kir', `k${cp(0x131)}r`, 'KIR']);
    expect(a.options.map((o) => o.issue)).toEqual([null, null, 'duplicate']);
    expect(a.options[2]?.duplicateOf).toBe(0);
    expect(a.code).toBeNull();
    expect(a.kept).toEqual(['kir', `k${cp(0x131)}r`]);
  });

  it('fewer than two DISTINCT options is poll.invalid_options, however many entries there are', () => {
    expect(analyzePollDraft('Q', ['a']).code).toBe('poll.invalid_options');
    expect(analyzePollDraft('Q', ['a', 'A', ' a ']).code).toBe('poll.invalid_options');
    expect(analyzePollDraft('Q', ['', '']).code).toBe('poll.invalid_options');
  });

  it('more distinct options than the room allows is poll.invalid_options', () => {
    const many = Array.from({ length: 11 }, (_, i) => `o${i}`);
    expect(analyzePollDraft('Q', many).code).toBe('poll.invalid_options');
    expect(analyzePollDraft('Q', many.slice(0, 10)).code).toBeNull();
    expect(analyzePollDraft('Q', many.slice(0, 5), { perRoom: 20, options: 4 }).code).toBe('poll.invalid_options');
  });

  it('an over-long question or option is refused, never cut (protocol.invalid_payload)', () => {
    expect(analyzePollDraft('q'.repeat(PollQuestionMaxLen), ['a', 'b']).code).toBeNull();
    expect(analyzePollDraft('q'.repeat(PollQuestionMaxLen + 1), ['a', 'b']).code).toBe('protocol.invalid_payload');
    const long = analyzePollDraft('Q', ['a', 'o'.repeat(PollOptionMaxLen + 1)]);
    expect(long.code).toBe('protocol.invalid_payload');
    expect(long.options[1]?.issue).toBe('invalid');
    expect(analyzePollDraft('Q', ['a', 'o'.repeat(PollOptionMaxLen)]).code).toBeNull();
  });

  it('length is counted in code points: 120 astral characters fit', () => {
    expect(analyzePollDraft('Q', ['a', cp(0x1f600).repeat(PollOptionMaxLen)]).code).toBeNull();
    expect(analyzePollDraft('Q', ['a', cp(0x1f600).repeat(PollOptionMaxLen + 1)]).code).toBe('protocol.invalid_payload');
  });

  it('only the first 20 entries are read; the rest are ignored (even a bad one)', () => {
    const entries = [...Array.from({ length: 20 }, (_, i) => (i < 2 ? `o${i}` : '')), 'x'.repeat(500)];
    const a = analyzePollDraft('Q', entries);
    expect(a.code).toBeNull();
    expect(a.options[20]?.issue).toBe('ignored');
    expect(a.kept).toEqual(['o0', 'o1']);
  });

  it('the hub order: question, then options in order, then the count', () => {
    expect(analyzePollDraft('', ['o'.repeat(500)]).code).toBe('poll.question_required');
    expect(analyzePollDraft('Q', ['o'.repeat(500)]).code).toBe('protocol.invalid_payload');
  });
});

describe('preparePoll', () => {
  it('returns the payload the hub would store: cleaned question and options, the flag as given', () => {
    expect(preparePoll(' Q ', ['b', 'B', 'a'], true)).toEqual({ ok: true, payload: { question: 'Q', options: ['b', 'a'], anonymous: true } });
  });
  it('returns the refusal with the analysis for the form', () => {
    const r = preparePoll('Q', ['x'], false);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('poll.invalid_options');
      expect(r.analysis.kept).toEqual(['x']);
    }
  });
});

describe('pollLimitsOf', () => {
  it('takes the announced limits, never above the protocol ceiling of options, and falls back on odd values', () => {
    expect(pollLimitsOf({ pollMaxPerRoom: 5, pollMaxOptions: 6 })).toEqual({ perRoom: 5, options: 6 });
    expect(pollLimitsOf({ pollMaxPerRoom: 5, pollMaxOptions: 99 })).toEqual({ perRoom: 5, options: 10 });
    expect(pollLimitsOf({ pollMaxOptions: 1 }).options).toBe(2);
    expect(pollLimitsOf({ pollMaxPerRoom: 0, pollMaxOptions: Number.NaN })).toEqual(DEFAULT_POLL_LIMITS);
    expect(pollLimitsOf(null)).toEqual(DEFAULT_POLL_LIMITS);
  });
});

describe('parity with the hub fixtures (backend/internal/protocol/testdata/golden/c2s/poll.create)', () => {
  const read = (name: string): { payload: { question?: unknown; options?: string[]; anonymous?: boolean } } => JSON.parse(readFileSync(join(GOLDEN, name), 'utf8')) as never;
  const files = readdirSync(GOLDEN);

  it('every accepted fixture is cleaned to its canonical form', () => {
    const valid = files.filter((f) => f.startsWith('valid-') && !f.includes('.canonical.') && !f.includes('.expect.'));
    expect(valid.length).toBeGreaterThan(0);
    for (const f of valid) {
      const input = read(f).payload;
      const canonicalFile = f.replace('.json', '.canonical.json');
      const want = files.includes(canonicalFile) ? read(canonicalFile).payload : input;
      const got = preparePoll(String(input.question), input.options ?? [], input.anonymous === true);
      expect(got.ok, f).toBe(true);
      if (got.ok) expect(got.payload, f).toEqual({ question: want.question, options: want.options, anonymous: want.anonymous });
    }
  });

  it('every refused fixture gets the same code (a wrongly typed member never reaches this code: the wire validator refuses it)', () => {
    const invalid = files.filter((f) => f.startsWith('invalid-') && !f.endsWith('.expect.json') && f !== 'invalid-member-wrong-type.json' && f !== 'invalid-payload-not-object.json');
    expect(invalid.length).toBeGreaterThan(0);
    for (const f of invalid) {
      const want = JSON.parse(readFileSync(join(GOLDEN, f.replace('.json', '.expect.json')), 'utf8')) as { code: string };
      const input = read(f).payload;
      const got = preparePoll(String(input.question), input.options ?? [], false);
      expect(got.ok, f).toBe(false);
      if (!got.ok) expect(got.code, f).toBe(want.code);
    }
  });
});

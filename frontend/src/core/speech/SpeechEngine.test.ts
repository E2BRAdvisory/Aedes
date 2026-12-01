import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeClock } from '../webrtc/testing/FakePeerConnection';
import {
  BACKOFF_MAX_MS,
  MAX_FAILURE_STREAK,
  NETWORK_NOTICE_INTERVAL_MS,
  QUICK_END_MS,
  RESTART_DELAY_MS,
  STABLE_MS,
  SpeechEngine,
  backoffMs,
  getSpeechEngine,
  resolveRecognizerCtor,
  setSpeechEngine,
  type SpeechEngineError,
  type SpeechResult,
} from './SpeechEngine';
import { FakeRecognizer, FakeRecognizerCtor } from './testing';

let clock: FakeClock;
const make = (recognizer: typeof FakeRecognizerCtor | null = FakeRecognizerCtor) => new SpeechEngine({ recognizer, clock });
const rec = (): FakeRecognizer => {
  const r = FakeRecognizer.instances[0];
  if (r === undefined) throw new Error('no recogniser was created');
  return r;
};
const listener = () => {
  const results: SpeechResult[] = [];
  const errors: SpeechEngineError[] = [];
  return { results, errors, onResult: (r: SpeechResult) => results.push(r), onError: (e: SpeechEngineError) => errors.push(e) };
};

beforeEach(() => {
  clock = new FakeClock();
  FakeRecognizer.reset();
});
afterEach(() => {
  setSpeechEngine(null);
  vi.unstubAllGlobals();
});

describe('SpeechEngine: support and sharing', () => {
  it('without a recogniser constructor it is unsupported and subscribing is a no-op', () => {
    const e = make(null);
    const l = listener();
    const sub = e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    expect(e.supported).toBe(false);
    expect(e.getState()).toMatchObject({ supported: false, status: 'idle' });
    expect(sub.active).toBe(false);
    sub.setLanguage('it-IT');
    sub.release();
    expect(FakeRecognizer.instances).toHaveLength(0);
  });

  it('finds SpeechRecognition, then the webkit prefix, on the global scope', () => {
    class A {
      readonly kind = 'a';
    }
    class B {
      readonly kind = 'b';
    }
    expect(resolveRecognizerCtor({})).toBeNull();
    expect(resolveRecognizerCtor({ webkitSpeechRecognition: B })).toBe(B);
    expect(resolveRecognizerCtor({ SpeechRecognition: A, webkitSpeechRecognition: B })).toBe(A);
    expect(resolveRecognizerCtor({ SpeechRecognition: 'nope' })).toBeNull();
    vi.stubGlobal('webkitSpeechRecognition', FakeRecognizerCtor);
    const e = new SpeechEngine({ clock });
    expect(e.supported).toBe(true);
  });

  it('two consumers share ONE recogniser, started once, and both hear every result', () => {
    const e = make();
    const captions = listener();
    const commands = listener();
    const a = e.subscribe({ consumer: 'captions', lang: 'it-IT', ...captions });
    const b = e.subscribe({ consumer: 'commands', lang: 'it-IT', ...commands });
    expect(FakeRecognizer.instances).toHaveLength(1);
    expect(rec().startCalls).toBe(1);
    expect(rec()).toMatchObject({ continuous: true, interimResults: true, maxAlternatives: 1, lang: 'it-IT' });
    expect(e.getState()).toMatchObject({ status: 'listening', lang: 'it-IT', consumers: ['captions', 'commands'] });
    rec().result([['ciao a tutti', false]]);
    rec().result([['ciao a tutti', true]]);
    expect(captions.results.map((r) => [r.text, r.final])).toEqual([['ciao a tutti', false], ['ciao a tutti', true]]);
    expect(commands.results).toEqual(captions.results);
    expect(captions.results[0]).toMatchObject({ lang: 'it-IT', confidence: 0.9 });
    // releasing one keeps the session for the other; the last release aborts it
    a.release();
    expect(rec().abortCalls).toBe(0);
    expect(e.getState().consumers).toEqual(['commands']);
    b.release();
    expect(rec().abortCalls).toBe(1);
    expect(e.getState()).toMatchObject({ status: 'idle', lang: null, consumers: [] });
    clock.advance(10 * BACKOFF_MAX_MS);
    expect(rec().startCalls).toBe(1); // nothing restarts it
  });

  it('getSpeechEngine is one engine per tab; setSpeechEngine swaps it', () => {
    vi.stubGlobal('SpeechRecognition', FakeRecognizerCtor);
    const a = getSpeechEngine();
    expect(getSpeechEngine()).toBe(a);
    const own = make();
    expect(setSpeechEngine(own)).toBe(a);
    expect(getSpeechEngine()).toBe(own);
  });

  it('delivers only the new results of an event (resultIndex), trimmed, skipping empty ones', () => {
    const e = make();
    const l = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    rec().result([['  hello  ', true], ['   ', false], ['world', false]], 2);
    expect(l.results.map((r) => [r.text, r.final])).toEqual([['hello', true], ['world', false]]);
  });

  it('a consumer that throws neither breaks the others nor the recogniser', () => {
    const e = make();
    const ok = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', onResult: () => { throw new Error('boom'); }, onError: () => { throw new Error('boom'); } });
    e.subscribe({ consumer: 'commands', lang: 'en-US', ...ok });
    rec().result([['one', true]]);
    rec().error('not-allowed');
    expect(ok.results).toHaveLength(1);
    expect(ok.errors).toEqual([{ code: 'not-allowed', fatal: true }]);
  });
});

describe('SpeechEngine: the language of the captions wins', () => {
  it('commands alone use their language; the captions then take over and the engine restarts at once, without penalty', () => {
    const e = make();
    e.subscribe({ consumer: 'commands', lang: 'it-IT', ...listener() });
    expect(rec().langs).toEqual(['it-IT']);
    const cap = e.subscribe({ consumer: 'captions', lang: 'en-GB', ...listener() });
    expect(rec().abortCalls).toBe(1);
    expect(rec().langs).toEqual(['it-IT', 'en-GB']);
    expect(e.getState().lang).toBe('en-GB');
    // a later commands subscription does not displace the captions
    e.subscribe({ consumer: 'commands', lang: 'de-DE', ...listener() });
    expect(rec().langs).toEqual(['it-IT', 'en-GB']);
    expect(rec().running).toBe(true);
    // when the captions go, the most recent commands subscription decides
    cap.release();
    expect(rec().langs).toEqual(['it-IT', 'en-GB', 'de-DE']);
  });

  it('setLanguage of the captions restarts the recogniser; of a commands subscription behind them it does nothing', () => {
    const e = make();
    const cap = e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    const cmd = e.subscribe({ consumer: 'commands', lang: 'en-US', ...listener() });
    cmd.setLanguage('fr-FR');
    expect(rec().langs).toEqual(['en-US']);
    cap.setLanguage('es-ES');
    expect(rec().langs).toEqual(['en-US', 'es-ES']);
    expect(rec().startCalls).toBe(2);
  });

  it('with an asynchronous abort (as in browsers) the new language starts only after the end of the old session', () => {
    const e = make();
    e.subscribe({ consumer: 'commands', lang: 'it-IT', ...listener() });
    rec().asyncAbort = true;
    e.subscribe({ consumer: 'captions', lang: 'ja-JP', ...listener() });
    expect(rec().aborting).toBe(true);
    expect(rec().startCalls).toBe(1);
    rec().finishAbort();
    expect(rec().langs).toEqual(['it-IT', 'ja-JP']);
    expect(e.getState().failure).toBeNull();
  });

  it('a release and a new subscription before the end of the abort keep one session (no double start)', () => {
    const e = make();
    const first = e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    rec().asyncAbort = true;
    first.release();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    expect(rec().startCalls).toBe(1);
    rec().finishAbort();
    clock.advance(RESTART_DELAY_MS);
    expect(rec().startCalls).toBe(2);
    expect(rec().running).toBe(true);
  });
});

describe('SpeechEngine: automatic restart', () => {
  it('restarts after the session ends by itself, after the restart delay, in the same language', () => {
    const e = make();
    e.subscribe({ consumer: 'captions', lang: 'pt-BR', ...listener() });
    clock.advance(STABLE_MS); // a healthy session
    rec().end();
    expect(e.getState().status).toBe('waiting');
    clock.advance(RESTART_DELAY_MS - 1);
    expect(rec().startCalls).toBe(1);
    clock.advance(1);
    expect(rec().startCalls).toBe(2);
    expect(rec().langs).toEqual(['pt-BR', 'pt-BR']);
    expect(FakeRecognizer.instances).toHaveLength(1);
  });

  it('no-speech is a plain restart: no failure streak, no notice', () => {
    const e = make();
    const l = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    for (let i = 0; i < MAX_FAILURE_STREAK + 3; i++) {
      clock.advance(QUICK_END_MS + 10);
      rec().error('no-speech');
      rec().end();
      clock.advance(RESTART_DELAY_MS);
    }
    expect(rec().startCalls).toBe(MAX_FAILURE_STREAK + 4);
    expect(l.errors).toEqual([]);
    expect(e.getState().failure).toBeNull();
  });

  it('network errors back off exponentially and a result resets the backoff', () => {
    const e = make();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    const fail = (): void => {
      rec().error('network');
      rec().end();
    };
    fail();
    clock.advance(backoffMs(1) - 1);
    expect(rec().startCalls).toBe(1);
    clock.advance(1);
    expect(rec().startCalls).toBe(2);
    fail();
    clock.advance(backoffMs(2) - 1);
    expect(rec().startCalls).toBe(2);
    clock.advance(1);
    expect(rec().startCalls).toBe(3);
    // the service answers again
    rec().result([['back', true]]);
    fail();
    clock.advance(backoffMs(1));
    expect(rec().startCalls).toBe(4);
    expect(backoffMs(99)).toBe(BACKOFF_MAX_MS);
  });

  it('a storm of network errors yields one notice per interval and a bounded number of restarts', () => {
    const e = make();
    const l = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    rec().error('network');
    rec().error('network');
    rec().error('network');
    rec().end();
    expect(l.errors).toEqual([{ code: 'network', fatal: false }]);
    for (let i = 0; i < 3; i++) {
      clock.advance(backoffMs(i + 1));
      rec().error('network');
      rec().end();
    }
    expect(l.errors).toHaveLength(1); // still inside the interval
    clock.advance(NETWORK_NOTICE_INTERVAL_MS);
    rec().error('network');
    expect(l.errors).toHaveLength(2);
  });

  it('gives up after MAX_FAILURE_STREAK failures in a row: unavailable, stopped for good, announced once', () => {
    const e = make();
    const l = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    for (let i = 0; i <= MAX_FAILURE_STREAK; i++) {
      rec().error('audio-capture');
      rec().end();
      clock.advance(backoffMs(i + 1)); // exactly the wait: the new session does not live long enough to be healthy
    }
    expect(e.getState()).toMatchObject({ status: 'stopped', failure: 'unavailable' });
    expect(l.errors.filter((x) => x.fatal)).toEqual([{ code: 'unavailable', fatal: true }]);
    const starts = rec().startCalls;
    clock.advance(10 * BACKOFF_MAX_MS);
    expect(rec().startCalls).toBe(starts);
  });

  it('a session that ends at once without a result counts as a failure; a session that lived STABLE_MS does not', () => {
    const e = make();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    rec().end(); // died on start
    expect(e.getState().status).toBe('waiting');
    clock.advance(RESTART_DELAY_MS);
    expect(rec().startCalls).toBe(1); // backoff (1 s), not the plain restart delay
    clock.advance(backoffMs(1));
    expect(rec().startCalls).toBe(2);
    clock.advance(STABLE_MS);
    rec().end();
    clock.advance(RESTART_DELAY_MS);
    expect(rec().startCalls).toBe(3); // plain restart again: the streak was forgotten
  });

  it('a start() that throws InvalidStateError is treated as already running; any other throw backs off', () => {
    const e = make();
    const sub = e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    sub.release();
    rec().running = true; // the browser still holds our previous session
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    expect(e.getState().status).toBe('starting');
    rec().end();
    clock.advance(RESTART_DELAY_MS + 1_000);
    expect(rec().running).toBe(true);

    const e2 = make();
    FakeRecognizer.reset();
    e2.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    rec().end();
    rec().startError = new Error('nope');
    clock.advance(backoffMs(1));
    expect(e2.getState().status).toBe('waiting');
    clock.advance(backoffMs(2));
    expect(rec().running).toBe(true);
  });
});

describe('SpeechEngine: definitive stops', () => {
  it.each(['not-allowed', 'service-not-allowed', 'language-not-supported'] as const)('%s stops for good, aborts, tells every consumer once and never restarts', (code) => {
    const e = make();
    const a = listener();
    const b = listener();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...a });
    e.subscribe({ consumer: 'commands', lang: 'en-US', ...b });
    rec().error(code);
    rec().error(code);
    expect(a.errors).toEqual([{ code, fatal: true }]);
    expect(b.errors).toEqual([{ code, fatal: true }]);
    expect(e.getState()).toMatchObject({ status: 'stopped', failure: code });
    expect(rec().running).toBe(false);
    clock.advance(100 * BACKOFF_MAX_MS);
    expect(rec().startCalls).toBe(1);
  });

  it('a new subscription (a gesture) or retry() clears the stop and starts again', () => {
    const e = make();
    const first = e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    rec().error('not-allowed');
    first.release();
    expect(e.getState().status).toBe('stopped');
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    expect(e.getState()).toMatchObject({ status: 'listening', failure: null });
    expect(rec().startCalls).toBe(2);
    rec().error('service-not-allowed');
    e.retry();
    expect(e.getState()).toMatchObject({ status: 'listening', failure: null });
    expect(rec().startCalls).toBe(3);
  });
});

describe('SpeechEngine: dispose', () => {
  it('aborts the session, drops the timers and the handlers; nothing runs afterwards', () => {
    const e = make();
    const l = listener();
    const states: string[] = [];
    e.onState((s) => states.push(s.status));
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...l });
    clock.advance(STABLE_MS);
    rec().end();
    expect(clock.pending).toBe(1);
    e.dispose();
    expect(clock.pending).toBe(0);
    expect(rec().onresult).toBeNull();
    expect(rec().onend).toBeNull();
    expect(rec().onerror).toBeNull();
    clock.advance(10 * BACKOFF_MAX_MS);
    expect(rec().startCalls).toBe(1);
    expect(e.getState().status).toBe('stopped');
    expect(e.subscribe({ consumer: 'captions', lang: 'en-US', ...l }).active).toBe(false);
    e.dispose();
    expect(states.at(-1)).toBe('stopped');
  });

  it('disposing while the recogniser runs aborts it', () => {
    const e = make();
    e.subscribe({ consumer: 'captions', lang: 'en-US', ...listener() });
    e.dispose();
    expect(rec().abortCalls).toBe(1);
    expect(rec().running).toBe(false);
  });
});

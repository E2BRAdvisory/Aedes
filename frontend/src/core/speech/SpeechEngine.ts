/**
 * The tab's one speech recogniser ([05] P5-T13). Plain TypeScript: no React, no store.
 *
 * Why one: a browser hands a tab a single `SpeechRecognition` microphone session at a time, and two instances either fight
 * for it (`aborted`, `audio-capture`) or both stream the user's voice to the recognition service. The live captions and the
 * voice commands (P5-T14) therefore SHARE this engine through independent subscriptions:
 *
 *   const sub = engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult, onError });
 *   sub.setLanguage('en-US');   // the consumer changed its mind
 *   sub.release();              // always, on stop / unmount / leaving the room
 *
 * Rules:
 *  - the recogniser runs while at least one subscription exists, and is aborted (not `stop()`ped: nothing more is sent
 *    anywhere) when the last one is released;
 *  - **the language of the captions wins**: with a `captions` subscription the recogniser runs in ITS language, whatever the
 *    others asked (the commands then hear the captions' language; `SpeechResult.lang` tells what was used); without one, the
 *    most recent subscription decides. A change of the effective language restarts the recogniser at once, without backoff;
 *  - every subscription gets every result (interim and final);
 *  - the engine restarts by itself on `end` (the browsers end a continuous session after silence or a time limit) and on
 *    recoverable errors, with an exponential backoff on the injected clock: `network` and `audio-capture` errors, and
 *    sessions that end at once without a result, count as a failure streak (1 s, 2 s, 4 s ... 30 s); a result, or a session
 *    that lived `STABLE_MS`, resets it; `MAX_FAILURE_STREAK` in a row stops the engine for good (`unavailable`);
 *  - `network` notices (`onError({ code: 'network', fatal: false })`) are limited to one per `NETWORK_NOTICE_INTERVAL_MS`,
 *    so a flapping connection produces neither a restart storm nor a storm of toasts;
 *  - `not-allowed`, `service-not-allowed` and `language-not-supported` stop the engine DEFINITIVELY (`status: 'stopped'`,
 *    `failure` set, `onError({ fatal: true })` once to each subscription). A new `subscribe()` (a user gesture) or `retry()` clears it;
 *  - without a recogniser constructor `supported` is false and `subscribe()` returns an inert handle (`active: false`).
 *
 * The recogniser constructor and the clock are injected; the default constructor is `SpeechRecognition ??
 * webkitSpeechRecognition` of the global scope.
 */
import type { SessionClock } from '../webrtc/PeerSession';
import { REAL_CLOCK } from '../webrtc/PeerSession';

// ---- the slice of the Web Speech API this module uses (declared here: lib.dom does not carry it everywhere) --------------

export interface RecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence?: number;
}
export interface RecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: RecognitionAlternativeLike | undefined;
}
export interface RecognitionEventLike {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: RecognitionResultLike | undefined };
}
export interface RecognitionErrorLike {
  readonly error: string;
  readonly message?: string;
}
export interface RecognizerLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: ((ev: unknown) => void) | null;
  onend: ((ev: unknown) => void) | null;
  onerror: ((ev: RecognitionErrorLike) => void) | null;
  onresult: ((ev: RecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export type RecognizerCtor = new () => RecognizerLike;

// ---- public types ----------------------------------------------------------------------------------------------------------

export type SpeechConsumer = 'captions' | 'commands';
export type SpeechStatus = 'idle' | 'starting' | 'listening' | 'waiting' | 'stopped';
export type SpeechFailureCode =
  | 'not-allowed'
  | 'service-not-allowed'
  | 'language-not-supported'
  | 'network'
  | 'audio-capture'
  | 'unavailable'
  // Whisper (`whisper.ts`), non-fatal: the transcription service failed or refused one segment / is asked too often
  | 'service-error'
  | 'rate-limited';

export interface SpeechResult {
  /** Trimmed, never empty. */
  text: string;
  final: boolean;
  /** 0..1 when the browser reports it. */
  confidence: number | null;
  /** The language the recogniser ran in (the captions' one when they are subscribed). */
  lang: string;
}

export interface SpeechEngineError {
  code: SpeechFailureCode;
  /** True when the engine stopped for good; a throttled `network` notice is not fatal (the engine keeps retrying). */
  fatal: boolean;
}

export interface SpeechSubscriptionOptions {
  consumer: SpeechConsumer;
  /** BCP-47 tag for `SpeechRecognition.lang`. */
  lang: string;
  onResult: (result: SpeechResult) => void;
  onError?: (error: SpeechEngineError) => void;
  /**
   * The subscription is the user's explicit (re)start (a click: "start captions", "allow"), as opposed to the capture resuming by
   * itself (the microphone coming back on air). Only an explicit start clears a definitive stop of the Whisper source; the browser's
   * recogniser, which has always retried on any subscribe, ignores it.
   */
  restart?: boolean;
}

export interface SpeechSubscription {
  /** False for an inert handle (unsupported browser) and after `release()`. */
  readonly active: boolean;
  setLanguage(lang: string): void;
  /**
   * Idempotent. The last release aborts the recogniser. `flush` (Whisper only; the recogniser ignores it): the microphone went out of air
   * (mute, push-to-talk released): the segment recorded so far is closed and sent, and its text is still delivered to this subscription,
   * instead of being thrown away. Stop, leaving the room and a room change never flush. Calling `release({ flush: false })` AGAIN on a
   * subscription that was released with `flush` cancels that drain: the segment still being closed is not sent and an answer still on
   * its way is not delivered (stop, a room change and the room key turning on do it).
   */
  release(options?: { flush?: boolean }): void;
}

export interface SpeechEngineState {
  supported: boolean;
  status: SpeechStatus;
  /** Language the recogniser is configured with (`null` while nobody is subscribed). */
  lang: string | null;
  /** Why the engine is `stopped`, else `null`. */
  failure: SpeechFailureCode | null;
  consumers: readonly SpeechConsumer[];
}

export interface SpeechEngineOptions {
  /** `undefined`: `SpeechRecognition ?? webkitSpeechRecognition` of the global scope; `null`: no recogniser (unsupported). */
  recognizer?: RecognizerCtor | null;
  clock?: SessionClock;
}

// ---- constants ---------------------------------------------------------------------------------------------------------------

/** Delay before a plain restart (the session ended after silence or at the browser's time limit). */
export const RESTART_DELAY_MS = 250;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
/** A session that ends sooner than this without a result counts as a failure. */
export const QUICK_END_MS = 1_000;
/** A session that lived this long is healthy: the failure streak is forgotten. */
export const STABLE_MS = 5_000;
/** Consecutive failures after which the engine gives up (`unavailable`). */
export const MAX_FAILURE_STREAK = 8;
/** At most one `network`/`audio-capture` notice per this interval. */
export const NETWORK_NOTICE_INTERVAL_MS = 30_000;

/** The constructor of the browser's recogniser, `null` when there is none. */
export function resolveRecognizerCtor(scope: object = globalThis): RecognizerCtor | null {
  const w = scope as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as RecognizerCtor) : null;
}

export function backoffMs(streak: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, streak - 1));
}

interface Sub {
  readonly options: SpeechSubscriptionOptions;
  lang: string;
  /** Registration order, to pick "the most recent". */
  readonly seq: number;
}

const FATAL_CODES: ReadonlySet<string> = new Set(['not-allowed', 'service-not-allowed', 'language-not-supported']);

export class SpeechEngine {
  readonly supported: boolean;
  private readonly Ctor: RecognizerCtor | null;
  private readonly clock: SessionClock;
  private rec: RecognizerLike | null = null;
  private readonly subs = new Set<Sub>();
  private readonly listeners = new Set<(state: SpeechEngineState) => void>();
  private seq = 0;
  private disposed = false;

  private active = false; // between start() and the `end` event
  private aborting = false; // our own abort() is in flight
  private restartNow = false; // the abort is a language change: restart without delay or penalty
  private timer: unknown = null;
  private startedAt = 0;
  private gotResult = false;
  private streak = 0;
  private lastError: string | null = null;
  private lastNoticeAt: number | null = null;
  private runningLang: string | null = null;
  private state: SpeechEngineState;

  constructor(options: SpeechEngineOptions = {}) {
    this.Ctor = options.recognizer === undefined ? resolveRecognizerCtor() : options.recognizer;
    this.supported = this.Ctor !== null;
    this.clock = options.clock ?? REAL_CLOCK;
    this.state = { supported: this.supported, status: 'idle', lang: null, failure: null, consumers: [] };
  }

  getState(): SpeechEngineState {
    return this.state;
  }

  /** Listens to state changes; returns the unsubscribe function. */
  onState(listener: (state: SpeechEngineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribe(options: SpeechSubscriptionOptions): SpeechSubscription {
    if (!this.supported || this.disposed) return { active: false, setLanguage: () => undefined, release: () => undefined };
    const sub: Sub = { options, lang: options.lang, seq: ++this.seq };
    let live = true;
    this.subs.add(sub);
    // a gesture-driven subscription after a definitive stop is a retry
    if (this.state.failure !== null) this.clearFailure();
    this.reconcile();
    return {
      get active() {
        return live;
      },
      setLanguage: (lang) => {
        if (!live || sub.lang === lang) return;
        sub.lang = lang;
        this.reconcile();
      },
      release: () => {
        if (!live) return;
        live = false;
        this.subs.delete(sub);
        this.reconcile();
      },
    };
  }

  /** Clears a definitive stop and starts again if somebody is subscribed (call from a user gesture). */
  retry(): void {
    if (this.disposed) return;
    this.clearFailure();
    this.reconcile();
  }

  /** Aborts the recogniser, drops every subscription and listener. The engine cannot be used afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelTimer();
    this.subs.clear();
    const rec = this.rec;
    if (rec !== null) {
      rec.onstart = rec.onend = rec.onerror = rec.onresult = null;
      if (this.active) this.safely(() => { rec.abort(); });
    }
    this.rec = null;
    this.active = false;
    this.aborting = false;
    this.setState({ status: 'stopped', lang: null, consumers: [] });
    this.listeners.clear();
  }

  // ---- the state machine -------------------------------------------------------------------------------------------------

  /** The language the recogniser must run in: the captions' one when they are subscribed, else the most recent subscription's. */
  private effectiveLang(): string | null {
    let pick: Sub | null = null;
    for (const s of this.subs) {
      if (pick === null) pick = s;
      else if (s.options.consumer === 'captions' && pick.options.consumer !== 'captions') pick = s;
      else if ((s.options.consumer === 'captions') === (pick.options.consumer === 'captions') && s.seq > pick.seq) pick = s;
    }
    return pick?.lang ?? null;
  }

  private want(): boolean {
    return this.subs.size > 0 && this.state.failure === null && !this.disposed;
  }

  private reconcile(): void {
    if (this.disposed) return;
    const consumers = [...new Set([...this.subs].map((s) => s.options.consumer))];
    if (!this.want()) {
      this.cancelTimer();
      if (this.active && !this.aborting) this.abort(false);
      if (!this.active) this.setState({ status: this.state.failure !== null ? 'stopped' : 'idle', lang: this.effectiveLang(), consumers });
      else this.setState({ consumers });
      return;
    }
    const lang = this.effectiveLang();
    if (this.active) {
      if (!this.aborting && this.runningLang !== null && lang !== null && lang !== this.runningLang) this.abort(true);
      this.setState({ lang, consumers });
      return;
    }
    this.setState({ lang, consumers });
    if (this.timer !== null) return; // waiting out a backoff
    this.start(lang);
  }

  private abort(restart: boolean): void {
    const rec = this.rec;
    if (rec === null || !this.active) return;
    this.aborting = true;
    this.restartNow = restart;
    try {
      rec.abort();
    } catch {
      // the recogniser was not running after all: its `end` will not come, settle by hand
      this.onEnd();
    }
  }

  private ensureRecognizer(): RecognizerLike | null {
    if (this.rec !== null) return this.rec;
    if (this.Ctor === null) return null;
    const rec = new this.Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => {
      if (this.rec !== rec || !this.active) return;
      this.setState({ status: 'listening' });
    };
    rec.onresult = (ev) => {
      if (this.rec === rec) this.onResult(ev);
    };
    rec.onerror = (ev) => {
      if (this.rec === rec) this.onError(ev.error);
    };
    rec.onend = () => {
      if (this.rec === rec) this.onEnd();
    };
    this.rec = rec;
    return rec;
  }

  private start(lang: string | null): void {
    if (lang === null) return;
    const rec = this.ensureRecognizer();
    if (rec === null) return;
    rec.lang = lang;
    this.runningLang = lang;
    this.gotResult = false;
    this.lastError = null;
    this.startedAt = this.clock.now();
    // `active` before `start()`: a recogniser may report `start` synchronously
    this.active = true;
    this.aborting = false;
    this.setState({ status: 'starting', lang });
    try {
      rec.start();
    } catch (e) {
      if (e instanceof Error && e.name === 'InvalidStateError') return; // already started: its `end` will drive the machine
      this.active = false;
      this.failedCycle();
    }
  }

  private onResult(ev: RecognitionEventLike): void {
    const lang = this.runningLang ?? '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      const alt = r?.[0];
      if (r === undefined || alt === undefined) continue;
      const text = alt.transcript.trim();
      if (text === '') continue;
      this.gotResult = true;
      this.streak = 0;
      const out: SpeechResult = { text, final: r.isFinal, confidence: typeof alt.confidence === 'number' && Number.isFinite(alt.confidence) ? alt.confidence : null, lang };
      for (const s of [...this.subs]) this.safely(() => { s.options.onResult(out); });
    }
  }

  private onError(code: string): void {
    if (code === 'aborted') {
      // ours is ignored; one that the browser raised on its own is a plain end
      return;
    }
    if (FATAL_CODES.has(code)) {
      this.fail(code as SpeechFailureCode);
      return;
    }
    if (code === 'network' || code === 'audio-capture') {
      this.lastError = code;
      this.notice(code);
    }
    // `no-speech`, `bad-grammar`, unknown: the `end` that follows restarts the session
  }

  private onEnd(): void {
    const lived = this.clock.now() - this.startedAt;
    const ours = this.aborting;
    const restartNow = this.restartNow;
    this.active = false;
    this.aborting = false;
    this.restartNow = false;
    if (this.disposed) return;
    if (!this.want()) {
      this.reconcile();
      return;
    }
    if (ours && restartNow) {
      this.reconcile(); // language change: straight away, no penalty
      return;
    }
    if (lived >= STABLE_MS || this.gotResult) this.streak = 0;
    const failed = this.lastError !== null || (!ours && !this.gotResult && lived < QUICK_END_MS);
    this.lastError = null;
    if (failed) {
      this.failedCycle();
      return;
    }
    this.schedule(RESTART_DELAY_MS);
  }

  /** One more failed cycle: back off, or give up after `MAX_FAILURE_STREAK`. */
  private failedCycle(): void {
    this.streak++;
    if (this.streak > MAX_FAILURE_STREAK) {
      this.fail('unavailable');
      return;
    }
    this.schedule(backoffMs(this.streak));
  }

  private schedule(ms: number): void {
    this.cancelTimer();
    this.setState({ status: 'waiting' });
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.reconcile();
    }, ms);
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** The engine stops for good: every subscription hears it once. */
  private fail(code: SpeechFailureCode): void {
    if (this.state.failure !== null) return;
    this.cancelTimer();
    this.streak = 0;
    this.state = { ...this.state, failure: code };
    const subs = [...this.subs];
    if (this.active && !this.aborting) this.abort(false);
    this.setState({ status: 'stopped', failure: code });
    for (const s of subs) this.safely(() => { s.options.onError?.({ code, fatal: true }); });
  }

  private clearFailure(): void {
    this.streak = 0;
    this.lastError = null;
    this.state = { ...this.state, failure: null };
    if (this.state.status === 'stopped') this.setState({ status: 'idle' });
  }

  /** Throttled non-fatal notice (`network`, `audio-capture`). */
  private notice(code: 'network' | 'audio-capture'): void {
    const now = this.clock.now();
    if (this.lastNoticeAt !== null && now - this.lastNoticeAt < NETWORK_NOTICE_INTERVAL_MS) return;
    this.lastNoticeAt = now;
    for (const s of [...this.subs]) this.safely(() => { s.options.onError?.({ code, fatal: false }); });
  }

  private setState(patch: Partial<SpeechEngineState>): void {
    const next = { ...this.state, ...patch };
    if (next.status === this.state.status && next.lang === this.state.lang && next.failure === this.state.failure && next.consumers.join() === this.state.consumers.join()) return;
    this.state = next;
    for (const l of [...this.listeners]) this.safely(() => { l(next); });
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch {
      // a consumer must not break the recogniser or the other consumers
    }
  }
}

/**
 * What the captions need from a source of speech text: the browser's recogniser (this engine) or the server transcription
 * (`whisper.ts`). Both hand back a subscription; the caption controller picks the source by the engine of the request.
 */
export type SpeechSource = Pick<SpeechEngine, 'supported' | 'subscribe'>;

// ---- the tab's engine --------------------------------------------------------------------------------------------------------

let shared: SpeechEngine | null = null;

/** The one engine of the tab (created on first use from the global recogniser). */
export function getSpeechEngine(): SpeechEngine {
  shared ??= new SpeechEngine();
  return shared;
}

/** Test seam: replaces (or, with `null`, drops after disposing) the tab's engine. Returns the previous one, not disposed. */
export function setSpeechEngine(engine: SpeechEngine | null): SpeechEngine | null {
  const previous = shared;
  shared = engine;
  return previous;
}

/**
 * Live captions of one room visit ([05] P5-T13, [02] 5.9 and 7.2). Plain TypeScript: it talks to the bus, the DataChannel
 * mux, the signaling client and the shared `SpeechEngine`, and reports to the UI through a sink (`services.ts` writes the
 * sink into `collabStore`). It owns four things:
 *
 *  1. Capture. The local user's speech is recognised by the tab's `SpeechEngine` (a `captions` subscription) and the text is
 *     sent to the peers as DataChannel `speech` messages (<= 10/s by the spec; here interim results are spaced by
 *     `INTERIM_INTERVAL_MS`, final ones always go) and, for every peer whose DataChannel is not open, as ONE `caption.relay`
 *     broadcast through signaling (the relay codec seals it with `#clavis`). The relay reaches the peers that already got the
 *     DataChannel copy too: the receivers drop the duplicate (same sender, same `at`, `final` and text), so a channel that
 *     opens halfway through never shows a line twice. Text is normalised (`normalizeText`) and cut to 1000 code points.
 *  2. Reception. DataChannel `speech` and relayed `caption.relay` bodies go through ONE admission point (`admit`): shape,
 *     normalisation, duplicate and per-peer rate checks, the author is the channel owner or the server-set `senderId`
 *     (never a field of the message), then the line is re-emitted as `dc.speech` for `store/bindings.ts`.
 *  3. The room protocol. `caption.request_start` (a presenter asks everybody) -> a consent prompt in the store ->
 *     `accept()` / `decline()` -> `caption.consent` to the requester; NOTHING is captured before `accept()`. The requester is
 *     not prompted by the hub: its own capture starts when the request is acknowledged. `caption.stop` (also the hub's
 *     own, with the `senderId` of a member that is gone) ends the captures that a request started. `room.joined` replays
 *     the state to a late joiner or a resumed session, idempotently.
 *  4. Privacy gates. Starting with the microphone off needs `micOffConfirmed`; the recogniser listens ONLY while the
 *     microphone is on the air (`media.local{mic}`: a muted user, or one under push-to-talk who has not pressed, is not
 *     transcribed: the browser would otherwise keep listening to the system microphone); a permission refusal stops the
 *     capture for good with a state, never a retry loop.
 *
 * Two sources of speech text (`SpeechSource`): the browser's recogniser (`engine: 'webspeech'`, the tab's `SpeechEngine`) and the
 * server transcription (`engine: 'whisper'`, `whisper.ts`, P5-T15). The engine of the request (or of the user's own captions) picks
 * the source of the capture; both give results through the same subscription and everything after that (sharing, dedupe, the
 * consent and privacy gates) is the same. A Whisper capture sends the user's voice to the Aedes server, so it starts only after the
 * same explicit `accept()` / start gesture, and only while the microphone is on the air.
 */
import type { CoreEvents, EventBus } from '../events/EventBus';
import type { SignalingClient } from '../signaling/SignalingClient';
import { SignalingRequestError } from '../signaling/ack';
import { normalizeText } from '../signaling/normalize';
import { isSealedShape } from '../signaling/payloads';
import { SpeechTextMaxLen, type CaptionEngine, type ErrorCode, type SpeechBody } from '../signaling/protocol.gen';
import type { DataChannelMux } from '../webrtc/DataChannelMux';
import type { SessionClock } from '../webrtc/PeerSession';
import { REAL_CLOCK } from '../webrtc/PeerSession';
import { isBcp47Tag } from './languages';
import { getSpeechEngine, type SpeechEngine, type SpeechEngineError, type SpeechResult, type SpeechSource, type SpeechSubscription } from './SpeechEngine';

// ---- limits (choices: the spec bounds the DataChannel rate at 10/s and the relay at 5/s with a burst of 10) -------------------

/** Minimum spacing of interim results on the wire: 3.3/s, under both limits even with the final results mixed in. */
export const INTERIM_INTERVAL_MS = 300;
/** Messages accepted from one peer per `RECEIVE_WINDOW_MS`; the spec sends at most 10/s, so this is generous but bounded. */
export const RECEIVE_RATE_MAX = 20;
export const RECEIVE_WINDOW_MS = 1_000;
/** Recent lines remembered per peer to drop the second copy of a message that took both paths. */
export const DEDUPE_MEMORY = 32;

// ---- public types ----------------------------------------------------------------------------------------------------------

/** Where the local capture stands. `paused` = enabled but the microphone is not on the air. */
export type CaptionCapture = 'off' | 'listening' | 'paused' | 'denied' | 'unavailable';
export type CaptionConsent = 'none' | 'pending' | 'accepted' | 'declined';
export type CaptionsRefusal =
  | 'unsupported'
  | 'engine_unavailable'
  | 'engine_e2ee'
  | 'mic_off'
  | 'forbidden'
  | 'no_request'
  | 'invalid_language'
  | 'disposed'
  | ErrorCode;
export type CaptionsResult = { readonly ok: true } | { readonly ok: false; readonly code: CaptionsRefusal; readonly retryAfterMs?: number };

export interface CaptionRequest {
  /** Peer id of the presenter that asked. */
  from: string;
  lang: string;
  engine: CaptionEngine;
}

/** What the UI mirrors; every field is always pushed together (`publish`). */
export interface CaptionsView {
  /** The room is captioned (a request is stored in the hub). */
  running: boolean;
  lang: string | null;
  engine: CaptionEngine | null;
  requestedBy: string | null;
  consent: CaptionConsent;
  capture: CaptionCapture;
  /** Language of the local capture while there is one. */
  captureLang: string | null;
  /** Answers received by the requester (peer id -> accepted); only the requester has entries. */
  consents: Readonly<Record<string, boolean>>;
}

export interface CaptionsEnv {
  selfId(): string | null;
  /** The OTHER participants of the room. */
  peers(): readonly string[];
  isPresenter(): boolean;
  /** What the user asked for with the microphone toggle (`mediaStore.micWanted`). */
  micWanted(): boolean;
  /** What is on the air (`mediaStore.local.mic.enabled`). */
  micOnAir(): boolean;
  /** The server offers Whisper transcription (`features.captions.whisper.enabled`). Absent: offered whenever a Whisper source exists. */
  whisperEnabled?(): boolean;
  /**
   * The room is sealed with `#clavis` (the key is on, being derived or failed). Whisper is then neither offered nor accepted: its audio would
   * reach the server (and its speech-to-text provider) unencrypted, which is exactly what the key is there to prevent. Absent: not sealed.
   */
  sealed?(): boolean;
}

export interface CaptionsOptions {
  bus: EventBus;
  mux: Pick<DataChannelMux, 'on' | 'send' | 'fallbackActive'>;
  client: Pick<SignalingClient, 'request' | 'send'>;
  env: CaptionsEnv;
  /** Receives the whole view after every change. */
  sink: (view: CaptionsView) => void;
  engine?: SpeechEngine;
  /** The server-transcription source (`WhisperEngine`). Absent: Whisper is not offered. */
  whisper?: SpeechSource;
  clock?: SessionClock;
}

interface Pending {
  timer: unknown;
  body: SpeechBody | null;
}
interface Seen {
  keys: string[];
  windowStart: number;
  count: number;
}

const codePoints = (s: string): string[] => Array.from(s);

/** `normalizeText` of a speech fragment, `null` when [02] 2.7 refuses it. */
function speechText(raw: string): string | null {
  return normalizeText(raw, { min: 1, max: SpeechTextMaxLen, multiline: true });
}

/** The first `SpeechTextMaxLen` code points of an utterance cut in as many pieces as needed. */
export function chunkSpeech(text: string): string[] {
  const cps = codePoints(text);
  const out: string[] = [];
  for (let i = 0; i < cps.length; i += SpeechTextMaxLen) out.push(cps.slice(i, i + SpeechTextMaxLen).join(''));
  return out;
}

/**
 * A relayed body (already opened by the relay codec when it was sealed) as a `SpeechBody`, or `null`. Written as the twin of
 * `plainSpeech` (sealedFields.ts) and of the hub's `SpeechBody` rules, because a plaintext relay in a room without a key is
 * only checked by shape on the way in.
 */
export function speechBodyOf(value: unknown): SpeechBody | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || isSealedShape(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['text'] !== 'string' || typeof v['final'] !== 'boolean' || typeof v['at'] !== 'number') return null;
  if (!Number.isInteger(v['at']) || v['at'] < 0 || v['at'] > Number.MAX_SAFE_INTEGER) return null;
  const text = speechText(v['text']);
  if (text === null) return null;
  const lang = v['lang'];
  if (lang !== undefined && !isBcp47Tag(lang)) return null;
  return { text, final: v['final'], ...(lang !== undefined ? { lang } : {}), at: v['at'] };
}

const signatureOf = (r: CaptionRequest): string => `${r.from}|${r.lang}|${r.engine}`;

export class CaptionsController {
  private readonly o: CaptionsOptions;
  private readonly engine: SpeechEngine;
  private readonly whisper: SpeechSource | null;
  private readonly clock: SessionClock;
  private readonly offs: (() => void)[] = [];
  private sub: SpeechSubscription | null = null;
  private disposed = false;

  private request: CaptionRequest | null = null;
  private consent: CaptionConsent = 'none';
  private capture: CaptionCapture = 'off';
  /** What started the capture: a room request (ended by `caption.stop`) or the user alone. */
  private origin: 'request' | 'local' | null = null;
  private captureLang: string | null = null;
  /** The engine of the running (or paused) capture. */
  private captureEngine: CaptionEngine | null = null;
  /** Counts the subscriptions of the capture; a result is accepted from the live one, or from the one drained by a mute (see `onMic`). */
  private listenGen = 0;
  private drainGen = -1;
  /** The subscription released by the last mute, still waiting for its flushed segment (cancelled by a stop, a room change, the key). */
  private drained: SpeechSubscription | null = null;
  private consents: Record<string, boolean> = {};
  private roomId: string | null = null;

  private lastInterimAt = Number.NEGATIVE_INFINITY;
  private pending: Pending = { timer: null, body: null };
  /** The latest interim body of the utterance in progress (null after a final result or when none is running). */
  private lastInterim: SpeechBody | null = null;
  private readonly seen = new Map<string, Seen>();
  private epoch = 0;

  constructor(options: CaptionsOptions) {
    this.o = options;
    this.engine = options.engine ?? getSpeechEngine();
    this.whisper = options.whisper ?? null;
    this.clock = options.clock ?? REAL_CLOCK;
    const { bus, mux } = options;
    this.offs.push(
      mux.on('speech', (peerId, msg) => {
        this.admit(peerId, { text: msg.text, final: msg.final, ...(msg.lang !== undefined ? { lang: msg.lang } : {}), at: msg.at });
      }),
      bus.on('caption.relay', (env) => {
        const from = env.senderId;
        if (from === undefined || from === this.o.env.selfId() || !this.o.env.peers().includes(from)) return;
        const body = speechBodyOf(env.payload.body);
        if (body !== null) this.admit(from, body);
      }),
      bus.on('caption.request_start', (env) => {
        this.onRequest(env);
      }),
      bus.on('caption.stop', () => {
        this.onStop();
      }),
      bus.on('caption.consent', (env) => {
        this.onConsent(env);
      }),
      bus.on('room.joined', (env) => {
        this.onJoined(env.payload.roomId, env.payload.captions);
      }),
      bus.on('room.peer.left', (env) => {
        this.onPeerLeft(env.payload.peerId);
      }),
      bus.on('media.local', (p) => {
        if (p.role === 'mic') this.onMic(p.enabled);
      }),
      bus.on('room.exit', () => {
        this.dispose();
      }),
    );
  }

  get supported(): boolean {
    return this.engine.supported;
  }

  /** The engines this browser can capture with right now (the server's switch for Whisper is `offered`). */
  get engines(): { webspeech: boolean; whisper: boolean } {
    return { webspeech: this.engine.supported, whisper: this.offered('whisper') && this.canCapture('whisper') };
  }

  /** The engine may be asked for at all: Web Speech always (a browser without it just cannot capture), Whisper when the server offers it. */
  private offered(engine: CaptionEngine): boolean {
    return engine === 'webspeech' || (this.whisper !== null && this.o.env.whisperEnabled?.() !== false && !this.sealed());
  }

  /** The room key is on, pending or failed: nothing may go to the server in clear. */
  private sealed(): boolean {
    return this.o.env.sealed?.() === true;
  }

  /** Why the engine cannot be used right now (`null`: it can be asked for): a sealed room is its own reason. */
  private refusal(engine: CaptionEngine): CaptionsRefusal | null {
    if (engine === 'whisper' && this.sealed()) return 'engine_e2ee';
    return this.offered(engine) ? null : 'engine_unavailable';
  }

  private sourceFor(engine: CaptionEngine): SpeechSource | null {
    return engine === 'whisper' ? this.whisper : this.engine;
  }

  /** This browser can run the capture of the engine. */
  private canCapture(engine: CaptionEngine): boolean {
    return this.sourceFor(engine)?.supported === true;
  }

  /** Read after an `await`: the controller may have been disposed meanwhile, which the flow analysis of the caller cannot see. */
  private isDisposed(): boolean {
    return this.disposed;
  }

  // ---- commands ---------------------------------------------------------------------------------------------------------

  /**
   * A presenter asks the whole room to caption. Refused unless presenter-level, with a catalogue-shaped language, and (when
   * this browser can caption the presenter too) with the microphone on or `micOffConfirmed`. The capture of the presenter
   * starts when the hub has acknowledged the request.
   */
  async requestStart(lang: string, options: { engine?: CaptionEngine; micOffConfirmed?: boolean } = {}): Promise<CaptionsResult> {
    if (this.disposed) return { ok: false, code: 'disposed' };
    const engine = options.engine ?? 'webspeech';
    if (!this.o.env.isPresenter()) return { ok: false, code: 'forbidden' };
    const refused = this.refusal(engine);
    if (refused !== null) return { ok: false, code: refused };
    if (!isBcp47Tag(lang)) return { ok: false, code: 'invalid_language' };
    const captureHere = this.canCapture(engine);
    if (captureHere && !this.o.env.micWanted() && options.micOffConfirmed !== true) return { ok: false, code: 'mic_off' };
    const epoch = this.epoch;
    try {
      await this.o.client.request('caption.request_start', { language: lang, engine });
    } catch (e) {
      return failure(e);
    }
    const self = this.o.env.selfId();
    if (this.isDisposed() || epoch !== this.epoch || self === null) return { ok: false, code: 'disposed' };
    this.request = { from: self, lang, engine };
    this.consent = 'accepted';
    this.consents = {};
    if (captureHere) this.beginCapture(lang, 'request', engine);
    else this.publish();
    return { ok: true };
  }

  /**
   * Presenter: ends the captions for everybody. The hub does not echo `caption.stop` to the requester, so the local state is
   * closed here once the request is acknowledged.
   */
  async stopForEveryone(): Promise<CaptionsResult> {
    if (this.disposed) return { ok: false, code: 'disposed' };
    if (!this.o.env.isPresenter()) return { ok: false, code: 'forbidden' };
    try {
      await this.o.client.request('caption.stop', {});
    } catch (e) {
      return failure(e);
    }
    if (this.isDisposed()) return { ok: false, code: 'disposed' };
    this.endRequest();
    return { ok: true };
  }

  /** Captions of the user alone: the speech is shared with the peers, nothing is asked of anybody. */
  startLocal(lang: string, options: { engine?: CaptionEngine; micOffConfirmed?: boolean } = {}): CaptionsResult {
    if (this.disposed) return { ok: false, code: 'disposed' };
    const engine = options.engine ?? 'webspeech';
    const refused = this.refusal(engine);
    if (refused !== null) return { ok: false, code: refused };
    if (!this.canCapture(engine)) return { ok: false, code: engine === 'webspeech' ? 'unsupported' : 'engine_unavailable' };
    if (!isBcp47Tag(lang)) return { ok: false, code: 'invalid_language' };
    if (!this.o.env.micWanted() && options.micOffConfirmed !== true) return { ok: false, code: 'mic_off' };
    this.beginCapture(lang, 'local', engine);
    return { ok: true };
  }

  /**
   * Stops the local capture. When it was started by a room request this is a refusal after the fact: the requester is told
   * (`accepted: false`) and the same request is not asked again (a resume replays it).
   */
  stopLocal(): void {
    if (this.disposed) return;
    const req = this.request;
    if (this.origin === 'request' && req !== null && req.from !== this.o.env.selfId() && this.consent === 'accepted') {
      this.answer(req, false);
      this.consent = 'declined';
    }
    this.finishUtterance(); // the words being said when the user stops are not thrown away
    this.endCapture();
  }

  /** The language of the running capture changes (the captions' language wins over any other consumer of the engine). */
  setLanguage(lang: string): CaptionsResult {
    if (this.disposed) return { ok: false, code: 'disposed' };
    if (!isBcp47Tag(lang)) return { ok: false, code: 'invalid_language' };
    // a paused capture (microphone off or push-to-talk not pressed) has no subscription, but it has a language: the next `listen()` uses it
    if (this.origin === null) return { ok: false, code: 'no_request' };
    this.captureLang = lang;
    this.sub?.setLanguage(lang);
    this.publish();
    return { ok: true };
  }

  /** The user agrees to the pending request: tells the requester and starts capturing in the requested language. */
  accept(options: { micOffConfirmed?: boolean } = {}): CaptionsResult {
    if (this.disposed) return { ok: false, code: 'disposed' };
    const req = this.request;
    if (req === null || this.consent !== 'pending') return { ok: false, code: 'no_request' };
    const refused = this.refusal(req.engine);
    if (refused !== null) return { ok: false, code: refused };
    if (!this.canCapture(req.engine)) return { ok: false, code: req.engine === 'webspeech' ? 'unsupported' : 'engine_unavailable' };
    if (!this.o.env.micWanted() && options.micOffConfirmed !== true) return { ok: false, code: 'mic_off' };
    this.answer(req, true);
    this.consent = 'accepted';
    this.beginCapture(req.lang, 'request', req.engine);
    return { ok: true };
  }

  /** The user refuses the pending request; a capture that an earlier request had started stops. */
  decline(): void {
    if (this.disposed) return;
    const req = this.request;
    if (req === null || this.consent !== 'pending') return;
    this.answer(req, false);
    this.consent = 'declined';
    if (this.origin === 'request') this.endCapture();
    this.publish();
  }

  /** Stops the capture, the timers and the listeners. Idempotent; the room exit runs it. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch++;
    this.drainGen = -1;
    this.endCapture(false);
    this.cancelInterim();
    for (const off of this.offs.splice(0)) off();
    this.seen.clear();
    this.request = null;
    this.consent = 'none';
    this.consents = {};
    this.origin = null;
    this.capture = 'off';
    this.o.sink(this.view());
  }

  // ---- the room protocol ----------------------------------------------------------------------------------------------------

  private onRequest(env: CoreEvents['caption.request_start']): void {
    const from = env.senderId;
    if (from === undefined || from === this.o.env.selfId()) return;
    const req: CaptionRequest = { from, lang: env.payload.language, engine: env.payload.engine };
    this.adopt(req, false);
  }

  /** A request arrived (live or replayed by `room.joined`). A repeat of the known one is not asked twice. */
  private adopt(req: CaptionRequest, replay: boolean): void {
    const known = this.request;
    if (known !== null && signatureOf(known) === signatureOf(req) && this.consent !== 'none') {
      if (!replay) this.publish();
      return;
    }
    this.request = req;
    this.consents = {};
    this.consent = req.from === this.o.env.selfId() ? (this.capture === 'listening' || this.capture === 'paused' ? 'accepted' : 'none') : 'pending';
    this.publish();
  }

  private onStop(): void {
    this.endRequest();
  }

  /** The room's captions are over (stop, stop d'ufficio, or a snapshot without them). */
  private endRequest(): void {
    this.request = null;
    this.consent = 'none';
    this.consents = {};
    if (this.origin === 'request') this.endCapture();
    this.publish();
  }

  private onConsent(env: CoreEvents['caption.consent']): void {
    const from = env.senderId;
    const self = this.o.env.selfId();
    if (from === undefined || self === null || this.request?.from !== self || !this.o.env.peers().includes(from)) return;
    this.consents = { ...this.consents, [from]: env.payload.accepted };
    this.publish();
  }

  private onJoined(roomId: string, state: { active: boolean; language: string; engine: CaptionEngine; requestedBy: string } | undefined): void {
    if (this.roomId !== null && this.roomId !== roomId) {
      // another room (a breakout move): what was consented to belongs to the old one
      this.endCapture();
      this.request = null;
      this.consent = 'none';
      this.consents = {};
    }
    this.roomId = roomId;
    if (state?.active === true) this.adopt({ from: state.requestedBy, lang: state.language, engine: state.engine }, true);
    else if (this.request !== null) this.endRequest();
    else this.publish();
  }

  private onPeerLeft(peerId: string): void {
    this.seen.delete(peerId);
    if (peerId in this.consents) {
      this.consents = Object.fromEntries(Object.entries(this.consents).filter(([id]) => id !== peerId));
      this.publish();
    }
  }

  private answer(req: CaptionRequest, accepted: boolean): void {
    // the requester may be gone (the hub keeps the state): then there is nobody to tell
    if (req.from !== this.o.env.selfId() && this.o.env.peers().includes(req.from)) this.o.client.send('caption.consent', { accepted }, { targetPeerId: req.from });
  }

  // ---- capture ------------------------------------------------------------------------------------------------------------------

  private beginCapture(lang: string, origin: 'request' | 'local', engine: CaptionEngine): void {
    if (this.sub !== null && this.captureEngine !== engine) {
      // the engine changed under a running capture (a new request asks for the other one): the old source goes first
      this.finishUtterance();
      this.sub.release();
      this.sub = null;
      this.flushPending(false);
    }
    this.origin = origin;
    this.captureLang = lang;
    this.captureEngine = engine;
    if (this.sub !== null) {
      // already capturing (an earlier request, or the user's own): only the language may change
      this.sub.setLanguage(lang);
      this.publish();
      return;
    }
    if (!this.o.env.micOnAir()) {
      this.capture = 'paused';
      this.publish();
      return;
    }
    this.listen(true);
  }

  /** `explicit`: the user's own start (a click); a capture that resumes because the microphone came back is not one. */
  private listen(explicit: boolean): void {
    const lang = this.captureLang;
    if (lang === null || this.sub !== null) return;
    this.capture = 'listening';
    const gen = ++this.listenGen;
    // a new subscription takes over: the answer of what a mute flushed goes to it, once (the engine hands it to this one only)
    this.drainGen = -1;
    this.drained = null;
    const sub = (this.sourceFor(this.captureEngine ?? 'webspeech') ?? this.engine).subscribe({
      consumer: 'captions',
      lang,
      ...(explicit ? { restart: true } : {}),
      onResult: (r) => {
        this.onSpeech(r, gen);
      },
      onError: (e) => {
        this.onEngineError(e);
      },
    });
    // a browser without a recogniser hands back an inert handle
    if (!sub.active) {
      this.capture = 'unavailable';
      this.o.bus.emit('media.notice', { level: 'warn', code: 'captions.unsupported', source: 'audio', message: 'Live captions are not supported by this browser.' });
    } else this.sub = sub;
    this.publish();
  }

  private endCapture(publish = true): void {
    this.sub?.release();
    this.sub = null;
    // a stop is a stop: what a muted capture was still transcribing is not shown, and not sent either
    this.drainGen = -1;
    this.drained?.release({ flush: false });
    this.drained = null;
    this.flushPending(false);
    this.lastInterim = null;
    this.origin = null;
    this.captureLang = null;
    this.captureEngine = null;
    this.capture = 'off';
    if (publish) this.publish();
  }

  /**
   * The room key changed (`pending` -> `on`, or a rejoin into a sealed room): a Whisper capture that is running stops, because from now on
   * its audio would reach the server in clear. A capture that a room request started tells the requester it is no longer on (the same
   * "refusal after the fact" as `stopLocal`), and the user is told why. Web Speech is not affected.
   */
  sealedChanged(): void {
    if (this.disposed || this.captureEngine !== 'whisper' || !this.sealed()) return;
    this.stopLocal();
    this.o.bus.emit('media.notice', {
      level: 'warn',
      code: 'captions.sealed',
      source: 'audio',
      message: 'Server transcription stopped: the room is end-to-end encrypted and the audio would reach the server unencrypted.',
    });
  }

  private onMic(onAir: boolean): void {
    if (this.disposed || this.origin === null || this.capture === 'denied' || this.capture === 'unavailable') return;
    if (onAir) {
      if (this.capture === 'paused') this.listen(false);
    } else if (this.capture === 'listening') {
      // the recogniser is aborted with the release: what it had heard so far is the last sentence, so it goes out as final first
      this.finishUtterance();
      // Whisper has no interim text: the segment it recorded so far is closed and sent (`flush`), and its answer is still shown
      // although the capture is paused by then (`drainGen`); a recogniser ignores the option
      this.drainGen = this.listenGen;
      this.sub?.release({ flush: true });
      this.drained = this.sub;
      this.sub = null;
      this.flushPending(false);
      this.capture = 'paused';
      this.publish();
    }
  }

  private onEngineError(e: SpeechEngineError): void {
    if (this.disposed) return;
    const notice = (level: 'warn' | 'error', code: string, message: string): void => {
      this.o.bus.emit('media.notice', { level, code, source: 'audio', message });
    };
    if (!e.fatal) {
      if (e.code === 'rate-limited') notice('warn', 'captions.rate', 'Live captions are paused for a moment: the transcription service is busy.');
      else if (e.code === 'service-error') notice('warn', 'captions.service', 'Live captions are interrupted: the transcription service did not answer.');
      else notice('warn', e.code === 'network' ? 'captions.network' : 'captions.audio', 'Live captions are interrupted: the recognition service is not reachable.');
      return;
    }
    this.sub?.release();
    this.sub = null;
    this.flushPending(false);
    if (e.code === 'not-allowed' || e.code === 'service-not-allowed') {
      this.capture = 'denied';
      notice('error', 'captions.denied', 'Permission to use speech recognition was denied.');
    } else {
      this.capture = 'unavailable';
      notice('error', e.code === 'language-not-supported' ? 'captions.language' : 'captions.unavailable', 'Live captions stopped: speech recognition is not available.');
    }
    this.publish();
  }

  // ---- outgoing speech ----------------------------------------------------------------------------------------------------------

  private onSpeech(r: SpeechResult, gen: number): void {
    if (this.disposed) return;
    // a result of a subscription that is neither the live one nor the one the last mute flushed is stale
    if (gen !== this.listenGen && gen !== this.drainGen) return;
    if (this.capture !== 'listening') {
      // only the answer of the segment flushed by the last mute (one at most), while the capture is paused
      if (this.capture !== 'paused' || gen !== this.drainGen) return;
    }
    if (gen === this.drainGen) this.drainGen = -1;
    const self = this.o.env.selfId();
    if (self === null) return;
    const lang = isBcp47Tag(r.lang) ? { lang: r.lang } : {};
    const at = Math.max(0, Math.floor(this.clock.now()));
    const pieces = r.final ? chunkSpeech(r.text) : [codePoints(r.text).slice(-SpeechTextMaxLen).join('')];
    const bodies: SpeechBody[] = [];
    for (const raw of pieces) {
      const text = speechText(raw);
      if (text !== null) bodies.push({ text, final: r.final, ...lang, at });
    }
    for (const body of bodies) {
      // the speaker sees their own words at once, unthrottled
      this.o.bus.emit('dc.speech', { peerId: self, speech: body });
    }
    const last = bodies[bodies.length - 1];
    if (last === undefined) return;
    if (r.final) {
      this.lastInterim = null;
      this.cancelInterim();
      for (const body of bodies) this.transmit(body);
      this.lastInterimAt = this.clock.now();
      return;
    }
    this.lastInterim = last; // sent or not yet: it is what the speaker has said so far
    const wait = this.lastInterimAt + INTERIM_INTERVAL_MS - this.clock.now();
    if (wait <= 0) {
      this.cancelInterim();
      this.lastInterimAt = this.clock.now();
      this.transmit(last);
      return;
    }
    this.pending.body = last;
    this.pending.timer ??= this.clock.setTimeout(() => {
      this.pending.timer = null;
      this.flushPending(true);
    }, wait);
  }

  /**
   * The utterance in progress ends without the recogniser's own final result (the microphone is muted or released under
   * push-to-talk, or the user stops the captions; the release aborts the recogniser, which then delivers nothing more): the
   * last interim text is promoted to a final line, shown to the speaker and sent to the peers, instead of being dropped.
   * NOTE: a variant that ends the recogniser with `stop()` (which lets the browser deliver its own final) was not chosen because
   * its behaviour differs between browsers; whether the interim text is a good enough last sentence is to be confirmed in a real Chrome.
   */
  private finishUtterance(): void {
    const body = this.lastInterim;
    this.lastInterim = null;
    this.cancelInterim();
    const self = this.o.env.selfId();
    if (body === null || self === null || this.disposed || this.capture !== 'listening') return;
    const final: SpeechBody = { ...body, final: true };
    this.o.bus.emit('dc.speech', { peerId: self, speech: final });
    this.lastInterimAt = this.clock.now();
    this.transmit(final);
  }

  private cancelInterim(): void {
    if (this.pending.timer !== null) this.clock.clearTimeout(this.pending.timer);
    this.pending = { timer: null, body: null };
  }

  private flushPending(send: boolean): void {
    const body = this.pending.body;
    this.cancelInterim();
    if (send && body !== null && !this.disposed && this.capture === 'listening') {
      this.lastInterimAt = this.clock.now();
      this.transmit(body);
    }
  }

  /**
   * DataChannel to every peer; ONE signaling relay (broadcast) when the mux says the collab channel of a peer has been down
   * for its grace (`fallbackActive`, 3 s, P4-T10) or when a send to a peer fails (a channel that is not open yet rejects).
   */
  private transmit(body: SpeechBody): void {
    let relay = false;
    const viaRelay = (): void => {
      if (relay) return;
      relay = true;
      this.o.client.send('caption.relay', { body });
    };
    for (const peerId of this.o.env.peers()) {
      if (this.o.mux.fallbackActive(peerId)) {
        viaRelay();
        continue;
      }
      this.o.mux.send(peerId, { t: 'speech', ...body }).catch(() => {
        if (!this.disposed) viaRelay();
      });
    }
  }

  // ---- incoming speech (the one admission point) ----------------------------------------------------------------------------------------

  private admit(peerId: string, body: SpeechBody): void {
    if (this.disposed || peerId === this.o.env.selfId()) return;
    const now = this.clock.now();
    let seen = this.seen.get(peerId);
    if (seen === undefined) this.seen.set(peerId, (seen = { keys: [], windowStart: now, count: 0 }));
    if (now - seen.windowStart >= RECEIVE_WINDOW_MS) {
      seen.windowStart = now;
      seen.count = 0;
    }
    if (++seen.count > RECEIVE_RATE_MAX) return;
    const key = `${body.final ? 'f' : 'i'}|${String(body.at)}|${body.text}`;
    if (seen.keys.includes(key)) return; // the copy that took the other path
    seen.keys.push(key);
    if (seen.keys.length > DEDUPE_MEMORY) seen.keys.shift();
    this.o.bus.emit('dc.speech', { peerId, speech: body });
  }

  // ---- view ---------------------------------------------------------------------------------------------------------------------

  private view(): CaptionsView {
    const r = this.request;
    return {
      running: r !== null,
      lang: r?.lang ?? null,
      engine: r?.engine ?? null,
      requestedBy: r?.from ?? null,
      consent: this.consent,
      capture: this.capture,
      captureLang: this.captureLang,
      consents: this.consents,
    };
  }

  private publish(): void {
    if (!this.disposed) this.o.sink(this.view());
  }
}

function failure(e: unknown): CaptionsResult {
  if (e instanceof SignalingRequestError) {
    const retry = e.detail?.retryAfterMs;
    return retry !== undefined ? { ok: false, code: e.code, retryAfterMs: retry } : { ok: false, code: e.code };
  }
  return { ok: false, code: 'client.disconnected' };
}

/**
 * Server-mode transcription for the live captions ([05] P5-T15, [03] 5.3): the second source of speech text next to the
 * browser's recogniser (`SpeechEngine`). Plain TypeScript: no React, no store. The captions controller picks the source by the
 * engine of the request and talks to both through the same `subscribe()` contract (`SpeechSource`).
 *
 * What it does:
 *  - records the call's microphone track (the one ON THE AIR, after noise suppression: `setMicTrack`; there is no second
 *    `getUserMedia` and the track is never stopped here, it is the call's) in short independent segments with `MediaRecorder`.
 *    A segment is a complete file: the next recorder is started BEFORE the current one is stopped, so no audio falls between two
 *    segments. `features.captions.whisper.segmentSeconds` sets the length (clamped to 2..30 s);
 *  - an AnalyserNode meters the microphone every `SAMPLE_MS`; a segment with less than `MIN_SPEECH_MS` of speech (or recorded while
 *    the track is disabled or muted: nothing is transcribed from a muted microphone), a tiny one and one that ends while a request is
 *    still in flight are dropped without being sent. There is never a queue: at most ONE request is in flight, which is also the
 *    server's limit per session. When the meter cannot run (no `AudioContext`, or one that the browser keeps suspended) the speech
 *    check is skipped and the size and mute checks remain;
 *  - the segment goes to the server as `transcribe.request` (base64, up to `WS_AUDIO_MAX_BYTES`) or, when it is longer, as the
 *    multipart `POST /api/v1/ai/transcribe` with the session's api token (`createWhisperTranscriber`);
 *  - the text that comes back is a FINAL result for every subscriber (`SpeechResult.final`); an empty text (the server's
 *    hallucination filter, or silence) says nothing;
 *  - failures: `transcribe.disabled` / `ai.disabled` / `ai.capability_disabled` stop the source for good (`unavailable`, fatal, one
 *    `onError` to each subscription; a new `subscribe()`, which is a user gesture, tries again); `transcribe.bad_audio` three times in
 *    a row means the server cannot read this browser's codec: same; a refusal for rate (`rate.limited`, `server.busy`, quotas)
 *    pauses the segments for its retry hint; everything else is skipped. Notices are non-fatal and at most one per
 *    `ERROR_NOTICE_INTERVAL_MS` (8 s). Privacy: the audio and the text are never logged, kept or echoed here.
 *
 * The recorder, the audio context, the stream factory and the clock are injected; the defaults are the browser's.
 */
import type { SignalingClient } from '../signaling/SignalingClient';
import { SignalingRequestError } from '../signaling/ack';
import {
  ERROR_CODES,
  TranscribeAudioMaxChars,
  TranscribeDurationMaxMs,
  TranscribeMimeTypes,
  TranslateLangCodePattern,
  type ErrorBody,
  type ErrorCode,
} from '../signaling/protocol.gen';
import type { SessionClock } from '../webrtc/PeerSession';
import { REAL_CLOCK } from '../webrtc/PeerSession';
import type { SpeechEngineError, SpeechFailureCode, SpeechResult, SpeechSource, SpeechSubscription, SpeechSubscriptionOptions } from './SpeechEngine';

// ---- constants ---------------------------------------------------------------------------------------------------------------

export const DEFAULT_SEGMENT_SECONDS = 3;
export const MIN_SEGMENT_SECONDS = 2;
export const MAX_SEGMENT_SECONDS = 30;
/** How often the microphone level is looked at. */
export const SAMPLE_MS = 50;
/** A level sample counts as speech from this RMS (about -40 dBFS, float samples). */
export const SPEECH_RMS = 0.01;
/** A segment needs at least this much speech to be worth a request. */
export const MIN_SPEECH_MS = 250;
/** A late sample (a throttled background tab) credits the whole gap, up to this much. */
export const MAX_CREDIT_MS = 1_000;
/** Segments shorter than this (a track change cut one) are not sent. */
export const MIN_SEGMENT_MS = 500;
/** An encoded segment smaller than this holds a container header and no speech. */
export const MIN_SEGMENT_BYTES = 1_024;
/** At most one notice of a failing service per this interval ([05] P5-T15). */
export const ERROR_NOTICE_INTERVAL_MS = 8_000;
/** Consecutive `transcribe.bad_audio` answers after which the source gives up. */
export const BAD_AUDIO_LIMIT = 3;
/** Consecutive recorder failures after which the source gives up. */
export const RECORDER_FAILURE_LIMIT = 3;
/** Delay before a recorder that stopped by itself (a device change, an error) is started again. */
export const RESTART_DELAY_MS = 250;
/** Pause after a rate refusal that carries no hint, and the longest pause a hint can ask for. */
export const DEFAULT_PAUSE_MS = 5_000;
export const MAX_PAUSE_MS = 30_000;
/** REST upload deadline (the server's upstream timeout is 30 s). */
export const REQUEST_TIMEOUT_MS = 35_000;
/**
 * The largest segment the WebSocket request carries: the base64 text stays under `TranscribeAudioMaxChars` with room for the
 * envelope (the per-type frame limit is 1 KiB above it); longer audio goes by REST.
 */
export const WS_AUDIO_MAX_BYTES = Math.floor((TranscribeAudioMaxChars - 2_048) / 4) * 3;
export const TRANSCRIBE_REST_PATH = '/api/v1/ai/transcribe';

/** Recorder types in the order of preference: Opus in WebM or Ogg first, the MP4 of Safari last. All are in the server's allowlist. */
export const RECORDER_MIME_CANDIDATES: readonly string[] = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
];

const FATAL_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['transcribe.disabled', 'ai.disabled', 'ai.capability_disabled']);
const PAUSE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['rate.limited', 'server.busy', 'ai.quota_exceeded', 'ai.budget_exceeded', 'ai.upstream_rate_limited']);
const OFFLINE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['client.disconnected', 'client.timeout', 'server.unavailable', 'server.shutting_down']);

// ---- the slices of the browser APIs this module uses -----------------------------------------------------------------------------

export interface RecorderLike {
  readonly state: string;
  ondataavailable: ((event: { readonly data: Blob }) => void) | null;
  onstop: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}
export interface RecorderCtorLike {
  new (stream: MediaStream, options?: { mimeType?: string }): RecorderLike;
  isTypeSupported?(type: string): boolean;
}
export interface AnalyserLike {
  fftSize: number;
  getFloatTimeDomainData(array: Float32Array): void;
}
export interface AudioSourceLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}
export interface AudioContextLike {
  readonly state: string;
  createMediaStreamSource(stream: MediaStream): AudioSourceLike;
  createAnalyser(): AnalyserLike;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}
export type AudioContextCtorLike = new () => AudioContextLike;

/** `MediaRecorder` of the global scope, `null` when there is none. */
export function resolveRecorderCtor(scope: object = globalThis): RecorderCtorLike | null {
  const ctor = (scope as { MediaRecorder?: unknown }).MediaRecorder;
  return typeof ctor === 'function' ? (ctor as RecorderCtorLike) : null;
}

/** `AudioContext ?? webkitAudioContext` of the global scope, `null` when there is none. */
export function resolveAudioContextCtor(scope: object = globalThis): AudioContextCtorLike | null {
  const w = scope as { AudioContext?: unknown; webkitAudioContext?: unknown };
  const ctor = w.AudioContext ?? w.webkitAudioContext;
  return typeof ctor === 'function' ? (ctor as AudioContextCtorLike) : null;
}

/** The first candidate type this recorder can write and the server accepts, `null` when there is none. */
export function pickRecorderMime(ctor: RecorderCtorLike | null): string | null {
  if (ctor === null || typeof ctor.isTypeSupported !== 'function') return null;
  for (const mime of RECORDER_MIME_CANDIDATES) {
    try {
      if (ctor.isTypeSupported(mime) && TranscribeMimeTypes.includes(baseMime(mime))) return mime;
    } catch {
      // a recorder that throws on a type does not support it
    }
  }
  return null;
}

/** `audio/webm;codecs=opus` -> `audio/webm`. */
export function baseMime(mime: string): string {
  const i = mime.indexOf(';');
  return (i < 0 ? mime : mime.slice(0, i)).trim().toLowerCase();
}

/** Clamps the advertised segment length to what the engine can record and the server accepts. */
export function clampSegmentSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_SEGMENT_SECONDS;
  return Math.min(MAX_SEGMENT_SECONDS, Math.max(MIN_SEGMENT_SECONDS, Math.round(value)));
}

const LANGUAGE = new RegExp(TranslateLangCodePattern);

/** The caption language as the server takes it (a catalogue code), or `undefined`: the server then uses its own configuration. */
export function whisperLanguage(tag: string | null | undefined): string | undefined {
  return typeof tag === 'string' && tag.length <= 35 && LANGUAGE.test(tag) ? tag : undefined;
}

/** Standard base64 of some bytes, in slices so that a large segment does not overflow the argument limit. */
export function bytesToBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8_192) text += String.fromCharCode(...bytes.subarray(i, i + 8_192));
  return btoa(text);
}

/** Root mean square of float samples. */
export function rms(samples: ArrayLike<number>): number {
  const n = samples.length;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

// ---- the transcriber (what a finished segment is sent with) ------------------------------------------------------------------------

export interface WhisperSegment {
  readonly blob: Blob;
  /** A bare type of the server's allowlist (`audio/webm`, `audio/ogg`, `audio/mp4`). */
  readonly mimeType: string;
  /** Integer, 0..30000. */
  readonly durationMs: number;
  readonly language?: string;
}
export interface WhisperReply {
  readonly text: string;
}
/** Rejects with a `SignalingRequestError` (a code of the registry) for every failure the engine must tell apart. */
export type WhisperTranscribe = (segment: WhisperSegment, signal: AbortSignal) => Promise<WhisperReply>;

export interface WhisperTranscriberOptions {
  client: Pick<SignalingClient, 'request'>;
  /** Full value of the `Authorization` header (`Bearer <apiToken>`) while a room is joined. Never logged or stored here. */
  authorization(): string | undefined;
  fetch?: typeof fetch;
  clock?: SessionClock;
  url?: string;
}

const EXTENSIONS: Readonly<Record<string, string>> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };

const isErrorCode = (value: unknown): value is ErrorCode => typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);

const failWith = (code: ErrorCode, retryAfterMs?: number): SignalingRequestError => {
  const detail: ErrorBody | undefined = retryAfterMs !== undefined && retryAfterMs > 0 ? { code, message: code, retryAfterMs } : undefined;
  return new SignalingRequestError(code, code, detail);
};

function codeOfStatus(status: number): ErrorCode {
  if (status === 401) return 'auth.unauthorized';
  if (status === 403) return 'auth.forbidden';
  if (status === 413 || status === 415) return 'transcribe.bad_audio';
  if (status === 429) return 'rate.limited';
  if (status === 503) return 'server.busy';
  return 'internal';
}

/**
 * The transport of the segments: `transcribe.request` over the signaling socket while the audio fits its frame, the multipart REST
 * call (the api token of the session in `Authorization`) for longer audio. Every failure is a `SignalingRequestError`.
 */
export function createWhisperTranscriber(options: WhisperTranscriberOptions): WhisperTranscribe {
  const clock = options.clock ?? REAL_CLOCK;
  const url = options.url ?? TRANSCRIBE_REST_PATH;

  const viaSocket = async (segment: WhisperSegment, signal: AbortSignal): Promise<WhisperReply> => {
    const audio = bytesToBase64(new Uint8Array(await segment.blob.arrayBuffer()));
    if (signal.aborted) throw failWith('client.disconnected');
    const response = await options.client.request('transcribe.request', {
      audio,
      mimeType: segment.mimeType,
      durationMs: segment.durationMs,
      ...(segment.language !== undefined ? { language: segment.language } : {}),
    });
    const result = response.kind === 'ack' ? response.result : undefined;
    if (result === undefined) throw failWith('internal');
    return { text: result.text };
  };

  const viaRest = async (segment: WhisperSegment, signal: AbortSignal): Promise<WhisperReply> => {
    const authorization = options.authorization();
    if (authorization === undefined) throw failWith('auth.unauthorized');
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    const form = new FormData();
    form.set('file', new File([segment.blob], 'segment.' + (EXTENSIONS[segment.mimeType] ?? 'bin'), { type: segment.mimeType }));
    if (segment.language !== undefined) form.set('language', segment.language);
    const abort = new AbortController();
    const onAbort = (): void => {
      abort.abort();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = clock.setTimeout(onAbort, REQUEST_TIMEOUT_MS);
    try {
      let res: Response;
      try {
        res = await fetchFn(url, { method: 'POST', headers: { Authorization: authorization }, body: form, signal: abort.signal, credentials: 'same-origin', cache: 'no-store' });
      } catch {
        throw failWith(signal.aborted ? 'client.disconnected' : 'client.timeout');
      }
      if (!res.ok) {
        let code = codeOfStatus(res.status);
        let retry: number | undefined;
        try {
          const body = (await res.json()) as { code?: unknown; details?: { retryAfterMs?: unknown } } | null;
          if (isErrorCode(body?.code)) code = body.code;
          const hint = body?.details?.retryAfterMs;
          if (typeof hint === 'number' && Number.isFinite(hint)) retry = hint;
        } catch {
          // a body that is not our JSON error: the status says enough
        }
        throw failWith(code, retry);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw failWith('internal');
      }
      const text = typeof body === 'object' && body !== null ? (body as { text?: unknown }).text : undefined;
      if (typeof text !== 'string') throw failWith('internal');
      return { text };
    } finally {
      clock.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };

  return (segment, signal) => (segment.blob.size > WS_AUDIO_MAX_BYTES ? viaRest(segment, signal) : viaSocket(segment, signal));
}

// ---- the engine ----------------------------------------------------------------------------------------------------------------------

export type WhisperStatus = 'idle' | 'listening' | 'waiting' | 'stopped';

export interface WhisperState {
  supported: boolean;
  status: WhisperStatus;
  /** Why the source is `stopped`, else `null`. */
  failure: SpeechFailureCode | null;
}

export interface WhisperStats {
  sent: number;
  /** Segments dropped before any request, by reason. */
  dropped: { short: number; small: number; silent: number; busy: number; throttled: number };
}

export interface WhisperEngineOptions {
  transcribe: WhisperTranscribe;
  /** Read at the start of every segment (the welcome of the session may change it). */
  segmentSeconds?: () => number | undefined;
  /** `undefined`: `MediaRecorder` of the global scope; `null`: none (unsupported). */
  recorder?: RecorderCtorLike | null;
  /** `undefined`: `AudioContext` of the global scope; `null`: none (no speech check). */
  audioContext?: AudioContextCtorLike | null;
  createStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  clock?: SessionClock;
}

interface Sub {
  readonly options: SpeechSubscriptionOptions;
  lang: string;
  readonly seq: number;
}

interface Segment {
  readonly rec: RecorderLike;
  chunks: Blob[];
  readonly startedAt: number;
  speechMs: number;
  timer: unknown;
  failed: boolean;
  done: boolean;
  /** Closed by a flush (the microphone went out of air): whoever was released for it hears its answer. */
  flush: boolean;
  /** The drain it was closed for was cancelled (stop, key turned on): it is not sent. */
  cancelled: boolean;
}

interface Meter {
  readonly source: AudioSourceLike;
  readonly analyser: AnalyserLike;
  readonly buffer: Float32Array;
}

const INERT: SpeechSubscription = { active: false, setLanguage: () => undefined, release: () => undefined };

export class WhisperEngine implements SpeechSource {
  readonly supported: boolean;
  private readonly o: WhisperEngineOptions;
  private readonly Recorder: RecorderCtorLike | null;
  private readonly AudioCtx: AudioContextCtorLike | null;
  private readonly mime: string | null;
  private readonly clock: SessionClock;
  private readonly subs = new Set<Sub>();
  /** Subscriptions released with `flush`: they still hear the answer of the segment that was closed for them. */
  private readonly draining = new Set<Sub>();
  /** The segment a flush is closing, until its `stop` event has been judged. */
  private closing: Segment | null = null;
  private seq = 0;
  private disposed = false;

  private track: MediaStreamTrack | null = null;
  private stream: MediaStream | null = null;
  private ctx: AudioContextLike | null = null;
  private meter: Meter | null = null;
  private running = false;
  private current: Segment | null = null;
  private sampleTimer: unknown = null;
  private restartTimer: unknown = null;
  private lastSampleAt = 0;

  private inFlight = false;
  private abort: AbortController | null = null;
  private requestSeq = 0;
  private pausedUntil = Number.NEGATIVE_INFINITY;
  private lastNoticeAt: number | null = null;
  private badAudio = 0;
  private recorderFailures = 0;
  private failure: SpeechFailureCode | null = null;
  private readonly counters: WhisperStats = { sent: 0, dropped: { short: 0, small: 0, silent: 0, busy: 0, throttled: 0 } };

  constructor(options: WhisperEngineOptions) {
    this.o = options;
    this.Recorder = options.recorder === undefined ? resolveRecorderCtor() : options.recorder;
    this.AudioCtx = options.audioContext === undefined ? resolveAudioContextCtor() : options.audioContext;
    this.mime = pickRecorderMime(this.Recorder);
    this.supported = this.mime !== null;
    this.clock = options.clock ?? REAL_CLOCK;
  }

  getState(): WhisperState {
    let status: WhisperStatus = 'idle';
    if (this.failure !== null) status = 'stopped';
    else if (this.subs.size > 0) status = this.running ? 'listening' : 'waiting';
    return { supported: this.supported, status, failure: this.failure };
  }

  getStats(): WhisperStats {
    return { sent: this.counters.sent, dropped: { ...this.counters.dropped } };
  }

  /** The track that is on the air (`null`: no microphone). A new track keeps the segment recorded so far and continues on the new one. */
  setMicTrack(track: MediaStreamTrack | null): void {
    if (this.disposed || track === this.track) return;
    this.track = track;
    if (!this.running) {
      this.reconcile();
      return;
    }
    const old = this.current;
    this.current = null;
    this.detachMeter();
    this.stream = null;
    if (old !== null) this.endSegment(old);
    const next = this.track;
    if (next !== null && this.want()) {
      this.stream = this.makeStream(next);
      this.attachMeter();
      this.startSegment();
    } else this.stopCycle();
  }

  subscribe(options: SpeechSubscriptionOptions): SpeechSubscription {
    if (!this.supported || this.disposed || options.consumer !== 'captions') return INERT;
    const sub: Sub = { options, lang: options.lang, seq: ++this.seq };
    // the capture is on again (the microphone came back): what a flush was still waiting for is answered to THIS subscription, once
    this.draining.clear();
    this.subs.add(sub);
    // only the user's explicit (re)start is a retry after a definitive stop: a capture that resumes because the microphone came back on
    // air must not undo it
    if (options.restart === true) {
      this.failure = null;
      this.badAudio = 0;
      this.recorderFailures = 0;
    }
    this.reconcile();
    let live = true;
    return {
      get active() {
        return live;
      },
      setLanguage: (lang) => {
        if (live) sub.lang = lang;
      },
      release: (releaseOptions) => {
        if (!live) {
          if (releaseOptions?.flush === false) this.cancelDrain(sub); // a second release with flush:false cancels the drain
          return;
        }
        live = false;
        this.subs.delete(sub);
        if (releaseOptions?.flush === true && this.subs.size === 0 && this.running && this.failure === null && !this.disposed) {
          // the microphone went out of air: close the segment recorded so far and send it; the subscription is kept as a listener for
          // that one answer (and for the request that may still be in flight) and dropped when no request is left
          this.draining.add(sub);
          const closing = this.current !== null; // its `stop` event may come later: the segment clears the draining set when it is judged
          this.stopCycle(true);
          if (!closing && !this.inFlight) this.draining.clear();
        } else this.reconcile();
      },
    };
  }

  /** The drain of a subscription released with `flush` is cancelled: the closing segment is not sent, an answer on its way is not delivered. */
  private cancelDrain(sub: Sub): void {
    if (!this.draining.delete(sub)) return;
    if (this.closing !== null) this.closing.cancelled = true;
    if (this.draining.size === 0 && this.subs.size === 0) this.cancelRequest();
  }

  /** Stops recording, aborts the request in flight and drops every subscription. The engine cannot be used afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopCycle();
    this.subs.clear();
    this.draining.clear();
    this.track = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx !== null) void ctx.close().catch(() => undefined);
  }

  // ---- the cycle: recorders in sequence, the meter, the timers -------------------------------------------------------------------

  private audible(): boolean {
    const t = this.track;
    return t !== null && t.enabled && !t.muted && t.readyState === 'live';
  }

  private want(): boolean {
    return this.subs.size > 0 && this.failure === null && !this.disposed && this.track !== null && this.track.readyState === 'live';
  }

  private reconcile(): void {
    if (this.disposed) return;
    const want = this.want();
    if (want && !this.running) this.startCycle();
    else if (!want && this.running) this.stopCycle();
  }

  private startCycle(): void {
    const track = this.track;
    if (track === null) return;
    this.running = true;
    this.stream = this.makeStream(track);
    this.attachMeter();
    this.lastSampleAt = this.clock.now();
    this.startSegment();
    this.scheduleSample();
  }

  /** `flush`: the segment in progress is closed and judged (it may be sent) instead of thrown away, and the request in flight is kept. */
  private stopCycle(flush = false): void {
    this.running = false;
    if (this.sampleTimer !== null) this.clock.clearTimeout(this.sampleTimer);
    if (this.restartTimer !== null) this.clock.clearTimeout(this.restartTimer);
    this.sampleTimer = this.restartTimer = null;
    const seg = this.current;
    this.current = null;
    if (seg !== null) {
      if (flush) {
        seg.flush = true;
        this.closing = seg;
        this.endSegment(seg);
      } else this.discard(seg);
    }
    this.detachMeter();
    this.stream = null;
    if (!flush) this.cancelRequest();
  }

  private makeStream(track: MediaStreamTrack): MediaStream | null {
    try {
      return this.o.createStream !== undefined ? this.o.createStream([track]) : new MediaStream([track]);
    } catch {
      return null;
    }
  }

  private attachMeter(): void {
    const stream = this.stream;
    if (this.meter !== null || stream === null || this.AudioCtx === null) return;
    try {
      const ctx = (this.ctx ??= new this.AudioCtx());
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2_048;
      source.connect(analyser);
      this.meter = { source, analyser, buffer: new Float32Array(analyser.fftSize) };
    } catch {
      this.meter = null; // no speech check: the size and mute checks remain
    }
  }

  private detachMeter(): void {
    const meter = this.meter;
    this.meter = null;
    if (meter === null) return;
    try {
      meter.source.disconnect();
    } catch {
      // already disconnected
    }
    // the context is kept (it was made in a user gesture) but idle
    const ctx = this.ctx;
    if (ctx !== null && ctx.state === 'running') void ctx.suspend().catch(() => undefined);
  }

  private scheduleSample(): void {
    if (this.sampleTimer !== null || !this.running) return;
    this.sampleTimer = this.clock.setTimeout(() => {
      this.sampleTimer = null;
      this.sample();
      this.scheduleSample();
    }, SAMPLE_MS);
  }

  /** One look at the microphone: credits the time since the last look as speech when the level says so. */
  private sample(): void {
    const now = this.clock.now();
    const dt = Math.min(Math.max(0, now - this.lastSampleAt), MAX_CREDIT_MS);
    this.lastSampleAt = now;
    const seg = this.current;
    if (seg === null || !this.audible() || !this.speaking()) return;
    seg.speechMs += dt;
  }

  private speaking(): boolean {
    const meter = this.meter;
    // no meter, or a context the browser keeps suspended: the check cannot be made, so it does not drop anything
    if (meter === null || this.ctx === null || this.ctx.state !== 'running') return true;
    meter.analyser.getFloatTimeDomainData(meter.buffer);
    return rms(meter.buffer) >= SPEECH_RMS;
  }

  private segmentMs(): number {
    return clampSegmentSeconds(this.o.segmentSeconds?.()) * 1_000;
  }

  private startSegment(): void {
    const stream = this.stream;
    const Recorder = this.Recorder;
    if (stream === null || Recorder === null || this.mime === null || !this.want()) return;
    try {
      const rec = new Recorder(stream, { mimeType: this.mime });
      const seg: Segment = { rec, chunks: [], startedAt: this.clock.now(), speechMs: 0, timer: null, failed: false, done: false, flush: false, cancelled: false };
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) seg.chunks.push(e.data);
      };
      rec.onstop = () => {
        this.onSegmentStop(seg);
      };
      rec.onerror = () => {
        seg.failed = true;
      };
      rec.start();
      seg.timer = this.clock.setTimeout(() => {
        this.rotate(seg);
      }, this.segmentMs());
      this.current = seg;
    } catch {
      this.recorderFailed();
    }
  }

  /** The segment is full: the next recorder starts first (no gap), then this one stops and is judged. */
  private rotate(seg: Segment): void {
    if (this.current !== seg) return;
    seg.timer = null;
    this.current = null;
    this.startSegment();
    this.endSegment(seg);
  }

  /** Stops a recorder and lets its `stop` event deliver the segment. */
  private endSegment(seg: Segment): void {
    if (seg.timer !== null) this.clock.clearTimeout(seg.timer);
    seg.timer = null;
    try {
      if (seg.rec.state !== 'inactive') seg.rec.stop();
      else this.onSegmentStop(seg);
    } catch {
      this.onSegmentStop(seg);
    }
  }

  /** Throws a segment away without judging it (the cycle ended). The track is not touched: it is the call's. */
  private discard(seg: Segment): void {
    seg.done = true;
    if (seg.timer !== null) this.clock.clearTimeout(seg.timer);
    seg.timer = null;
    seg.chunks = [];
    seg.rec.ondataavailable = seg.rec.onstop = seg.rec.onerror = null;
    try {
      if (seg.rec.state !== 'inactive') seg.rec.stop();
    } catch {
      // not recording after all
    }
  }

  private onSegmentStop(seg: Segment): void {
    if (seg.done) return;
    seg.done = true;
    if (seg.timer !== null) this.clock.clearTimeout(seg.timer);
    seg.timer = null;
    seg.rec.ondataavailable = seg.rec.onstop = seg.rec.onerror = null;
    const spontaneous = this.current === seg;
    if (spontaneous) this.current = null;
    const durationMs = this.clock.now() - seg.startedAt;
    if (seg.failed) this.recorderFailed();
    else {
      this.recorderFailures = 0;
      this.judge(seg, durationMs);
    }
    if (seg.flush) {
      if (this.closing === seg) this.closing = null;
      if (!this.inFlight) this.draining.clear();
    } // nothing was sent for it (silence, too small, ...): nobody is left to wait for
    if (spontaneous) this.scheduleRestart();
  }

  private recorderFailed(): void {
    if (++this.recorderFailures >= RECORDER_FAILURE_LIMIT) {
      this.fail('unavailable');
      return;
    }
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (!this.running || this.restartTimer !== null || this.current !== null) return;
    this.restartTimer = this.clock.setTimeout(() => {
      this.restartTimer = null;
      if (!this.running || this.current !== null) return;
      // the track may have ended meanwhile: then nothing is recorded until a new one is set
      if (this.want()) this.startSegment();
      else this.stopCycle();
    }, RESTART_DELAY_MS);
  }

  // ---- what happens to a segment ------------------------------------------------------------------------------------------------

  private judge(seg: Segment, durationMs: number): void {
    const chunks = seg.chunks;
    seg.chunks = [];
    if (seg.cancelled) return;
    if (this.disposed || this.subs.size + this.draining.size === 0 || this.failure !== null || this.mime === null) return;
    const mimeType = baseMime(this.mime);
    const blob = new Blob(chunks, { type: mimeType });
    const drop = this.counters.dropped;
    if (durationMs < MIN_SEGMENT_MS) drop.short++;
    else if (blob.size < MIN_SEGMENT_BYTES) drop.small++;
    else if (seg.speechMs < MIN_SPEECH_MS) drop.silent++;
    else if (this.inFlight) drop.busy++;
    else if (this.clock.now() < this.pausedUntil) drop.throttled++;
    else this.send(blob, mimeType, durationMs);
  }

  /** Who hears what the source produces: the live subscriptions and those draining a flushed segment. */
  private audience(): Sub[] {
    return [...this.subs, ...this.draining];
  }

  private effectiveLang(): string | null {
    let pick: Sub | null = null;
    for (const s of this.audience()) if (pick === null || s.seq > pick.seq) pick = s;
    return pick?.lang ?? null;
  }

  private send(blob: Blob, mimeType: string, durationMs: number): void {
    const lang = this.effectiveLang();
    const language = whisperLanguage(lang);
    const abort = new AbortController();
    const token = ++this.requestSeq;
    this.inFlight = true;
    this.abort = abort;
    this.counters.sent++;
    const segment: WhisperSegment = {
      blob,
      mimeType,
      durationMs: Math.min(TranscribeDurationMaxMs, Math.max(0, Math.round(durationMs))),
      ...(language !== undefined ? { language } : {}),
    };
    let pending: Promise<WhisperReply>;
    try {
      pending = this.o.transcribe(segment, abort.signal);
    } catch (e) {
      pending = Promise.reject(e instanceof Error ? e : new Error('transcribe'));
    }
    pending.then(
      (reply) => {
        if (this.disposed || token !== this.requestSeq) return;
        this.settle();
        this.badAudio = 0;
        this.deliver(reply.text, lang);
        this.draining.clear();
      },
      (error: unknown) => {
        if (this.disposed || token !== this.requestSeq) return;
        this.settle();
        this.onFailure(error);
        this.draining.clear();
      },
    );
  }

  private settle(): void {
    this.inFlight = false;
    this.abort = null;
  }

  /** The request in flight (if any) is abandoned: its answer, when it comes, is ignored. */
  private cancelRequest(): void {
    this.requestSeq++;
    this.inFlight = false;
    const abort = this.abort;
    this.abort = null;
    this.draining.clear();
    abort?.abort();
  }

  private deliver(text: string, lang: string | null): void {
    const trimmed = text.trim();
    if (trimmed === '') return; // silence or a phantom phrase filtered by the server
    const result: SpeechResult = { text: trimmed, final: true, confidence: null, lang: lang ?? '' };
    for (const s of this.audience()) this.safely(() => { s.options.onResult(result); });
  }

  private onFailure(error: unknown): void {
    const code: ErrorCode = error instanceof SignalingRequestError ? error.code : 'client.disconnected';
    if (FATAL_CODES.has(code)) {
      this.fail('unavailable');
      return;
    }
    if (code === 'transcribe.bad_audio') {
      if (++this.badAudio >= BAD_AUDIO_LIMIT) {
        this.fail('unavailable');
        return;
      }
      this.notice('service-error');
      return;
    }
    if (PAUSE_CODES.has(code)) {
      const hint = error instanceof SignalingRequestError ? error.detail?.retryAfterMs : undefined;
      this.pausedUntil = this.clock.now() + Math.min(MAX_PAUSE_MS, hint !== undefined && hint > 0 ? hint : DEFAULT_PAUSE_MS);
      this.notice('rate-limited');
      return;
    }
    this.notice(OFFLINE_CODES.has(code) ? 'network' : 'service-error');
  }

  /** The source stops for good: every subscription hears it once. */
  private fail(code: SpeechFailureCode): void {
    if (this.failure !== null) return;
    this.failure = code;
    this.draining.clear();
    this.stopCycle();
    for (const s of [...this.subs]) this.safely(() => { s.options.onError?.({ code, fatal: true }); });
  }

  /** A non-fatal notice, at most one per `ERROR_NOTICE_INTERVAL_MS`. */
  private notice(code: 'network' | 'service-error' | 'rate-limited'): void {
    const now = this.clock.now();
    if (this.lastNoticeAt !== null && now - this.lastNoticeAt < ERROR_NOTICE_INTERVAL_MS) return;
    this.lastNoticeAt = now;
    const error: SpeechEngineError = { code, fatal: false };
    for (const s of this.audience()) this.safely(() => { s.options.onError?.(error); });
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch {
      // a consumer must not break the others
    }
  }
}

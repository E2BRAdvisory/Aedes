import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SignalingRequestError } from '../signaling/ack';
import { TranscribeAudioMaxChars } from '../signaling/protocol.gen';
import { FakeClock, settle } from '../webrtc/testing/FakePeerConnection';
import type { SpeechEngineError, SpeechResult } from './SpeechEngine';
import {
  BAD_AUDIO_LIMIT,
  DEFAULT_PAUSE_MS,
  ERROR_NOTICE_INTERVAL_MS,
  MAX_PAUSE_MS,
  MIN_SEGMENT_BYTES,
  RECORDER_FAILURE_LIMIT,
  RESTART_DELAY_MS,
  SAMPLE_MS,
  SPEECH_RMS,
  WS_AUDIO_MAX_BYTES,
  WhisperEngine,
  baseMime,
  bytesToBase64,
  clampSegmentSeconds,
  createWhisperTranscriber,
  pickRecorderMime,
  resolveAudioContextCtor,
  resolveRecorderCtor,
  rms,
  whisperLanguage,
  type AudioContextCtorLike,
  type RecorderCtorLike,
  type WhisperReply,
  type WhisperSegment,
  type WhisperTranscribe,
} from './whisper';

// ---- doubles ----------------------------------------------------------------------------------------------------------------------

/** A MediaRecorder: `stop()` delivers one blob and then the `stop` event, like the real one without a timeslice. */
class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static supported = new Set<string>(['audio/webm;codecs=opus', 'audio/webm']);
  static bytes = 4_096;
  static startError: Error | null = null;
  /** The `stop` event comes later, like in a real browser: `finishStop()` delivers it. */
  static deferStop = false;
  static isTypeSupported(type: string): boolean {
    return FakeRecorder.supported.has(type);
  }
  state: 'inactive' | 'recording' = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  startCalls = 0;
  stopCalls = 0;
  readonly mimeType: string;
  constructor(
    readonly stream: MediaStream,
    options?: { mimeType?: string },
  ) {
    this.mimeType = options?.mimeType ?? '';
    FakeRecorder.instances.push(this);
  }
  start(): void {
    this.startCalls++;
    if (FakeRecorder.startError !== null) throw FakeRecorder.startError;
    this.state = 'recording';
  }
  stop(): void {
    this.stopCalls++;
    if (this.state === 'inactive') throw new Error('InvalidStateError');
    this.state = 'inactive';
    if (FakeRecorder.deferStop) return;
    this.finishStop();
  }
  finishStop(): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(FakeRecorder.bytes)]) });
    this.onstop?.({});
  }
  /** The browser ends the recording by itself (the track ended, a device change). */
  endByItself(): void {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(FakeRecorder.bytes)]) });
    this.onstop?.({});
  }
  fail(): void {
    this.onerror?.({});
    this.endByItself();
  }
}
const RecorderCtor = FakeRecorder as unknown as RecorderCtorLike;

const level = { value: 0.1 };
class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static initial: 'running' | 'suspended' = 'running';
  state: string = FakeAudioContext.initial;
  closed = false;
  resumed = 0;
  suspended = 0;
  sources: { disconnected: boolean }[] = [];
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  createMediaStreamSource(): { connect(): void; disconnect(): void } {
    const source = { disconnected: false };
    this.sources.push(source);
    return {
      connect: () => undefined,
      disconnect: () => {
        source.disconnected = true;
      },
    };
  }
  createAnalyser(): { fftSize: number; getFloatTimeDomainData(a: Float32Array): void } {
    return {
      fftSize: 0,
      getFloatTimeDomainData: (a) => {
        a.fill(level.value);
      },
    };
  }
  resume(): Promise<void> {
    this.resumed++;
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    this.suspended++;
    this.state = 'suspended';
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}
const AudioCtor = FakeAudioContext as unknown as AudioContextCtorLike;

interface FakeTrack {
  enabled: boolean;
  muted: boolean;
  readyState: 'live' | 'ended';
  stopCalls: number;
  stop(): void;
}
const track = (): FakeTrack => ({
  enabled: true,
  muted: false,
  readyState: 'live',
  stopCalls: 0,
  stop() {
    this.stopCalls++;
  },
});
const asTrack = (t: FakeTrack): MediaStreamTrack => t as unknown as MediaStreamTrack;

interface Rig {
  clock: FakeClock;
  engine: WhisperEngine;
  transcribe: ReturnType<typeof vi.fn<WhisperTranscribe>>;
  mic: FakeTrack;
  results: SpeechResult[];
  errors: SpeechEngineError[];
  streams: MediaStreamTrack[][];
  segmentSeconds: { value: number | undefined };
  sub(lang?: string): ReturnType<WhisperEngine['subscribe']>;
}

function rig(options: { recorder?: RecorderCtorLike | null; audio?: AudioContextCtorLike | null; segmentSeconds?: number | undefined } = {}): Rig {
  const clock = new FakeClock();
  const transcribe = vi.fn<WhisperTranscribe>(() => Promise.resolve({ text: 'ciao a tutti' }));
  const mic = track();
  const streams: MediaStreamTrack[][] = [];
  const segmentSeconds = { value: 'segmentSeconds' in options ? options.segmentSeconds : 3 };
  const engine = new WhisperEngine({
    transcribe,
    segmentSeconds: () => segmentSeconds.value,
    recorder: options.recorder === undefined ? RecorderCtor : options.recorder,
    audioContext: options.audio === undefined ? AudioCtor : options.audio,
    createStream: (tracks) => {
      streams.push(tracks);
      return { tracks } as unknown as MediaStream;
    },
    clock,
  });
  engine.setMicTrack(asTrack(mic));
  const results: SpeechResult[] = [];
  const errors: SpeechEngineError[] = [];
  return {
    clock,
    engine,
    transcribe,
    mic,
    results,
    errors,
    streams,
    segmentSeconds,
    sub: (lang = 'it-IT') =>
      engine.subscribe({
        consumer: 'captions',
        lang,
        onResult: (r) => results.push(r),
        onError: (e) => errors.push(e),
      }),
  };
}

/** Lets one segment pass (the rotation timer) and the promise chains settle. */
async function oneSegment(t: Rig, seconds = 3): Promise<void> {
  t.clock.advance(seconds * 1_000);
  await settle();
}

beforeEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.supported = new Set(['audio/webm;codecs=opus', 'audio/webm']);
  FakeRecorder.bytes = 4_096;
  FakeRecorder.startError = null;
  FakeRecorder.deferStop = false;
  FakeAudioContext.instances = [];
  FakeAudioContext.initial = 'running';
  level.value = 0.1;
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---- pure helpers -------------------------------------------------------------------------------------------------------------------

describe('helpers', () => {
  it('clamps the advertised segment length to 2..30 s and falls back to the default', () => {
    expect(clampSegmentSeconds(undefined)).toBe(3);
    expect(clampSegmentSeconds(0)).toBe(3);
    expect(clampSegmentSeconds(Number.NaN)).toBe(3);
    expect(clampSegmentSeconds(1)).toBe(2);
    expect(clampSegmentSeconds(5.4)).toBe(5);
    expect(clampSegmentSeconds(300)).toBe(30);
  });

  it('sends a language only when it has the catalogue shape', () => {
    expect(whisperLanguage('it-IT')).toBe('it-IT');
    expect(whisperLanguage('zh-Hant-TW')).toBe('zh-Hant-TW');
    expect(whisperLanguage('x')).toBeUndefined();
    expect(whisperLanguage('it_IT')).toBeUndefined();
    expect(whisperLanguage('')).toBeUndefined();
    expect(whisperLanguage(null)).toBeUndefined();
  });

  it('encodes standard base64 in slices (a segment larger than one slice round-trips)', () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    const back = Uint8Array.from(atob(bytesToBase64(bytes)), (c) => c.charCodeAt(0));
    expect(back).toEqual(bytes);
    expect(bytesToBase64(new Uint8Array([104, 105]))).toBe('aGk=');
  });

  it('measures the level as the root mean square', () => {
    expect(rms([])).toBe(0);
    expect(rms([0, 0, 0])).toBe(0);
    expect(rms([0.5, -0.5])).toBeCloseTo(0.5);
  });

  it('the WebSocket limit leaves room for the envelope under the frame limit', () => {
    expect(WS_AUDIO_MAX_BYTES).toBeLessThan((TranscribeAudioMaxChars / 4) * 3);
    expect(Math.ceil(WS_AUDIO_MAX_BYTES / 3) * 4).toBeLessThanOrEqual(TranscribeAudioMaxChars - 2_048);
  });

  it('picks the first recorder type the browser writes and the server reads, and none without isTypeSupported', () => {
    expect(pickRecorderMime(RecorderCtor)).toBe('audio/webm;codecs=opus');
    FakeRecorder.supported = new Set(['audio/mp4']);
    expect(pickRecorderMime(RecorderCtor)).toBe('audio/mp4');
    FakeRecorder.supported = new Set(['audio/ogg;codecs=opus']);
    expect(pickRecorderMime(RecorderCtor)).toBe('audio/ogg;codecs=opus');
    FakeRecorder.supported = new Set(['audio/flac']);
    expect(pickRecorderMime(RecorderCtor)).toBeNull();
    expect(pickRecorderMime(null)).toBeNull();
    expect(pickRecorderMime((() => undefined) as unknown as RecorderCtorLike)).toBeNull();
    expect(baseMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(baseMime('Audio/MP4')).toBe('audio/mp4');
  });

  it('resolves the browser constructors from a scope', () => {
    expect(resolveRecorderCtor({})).toBeNull();
    expect(resolveRecorderCtor({ MediaRecorder: FakeRecorder })).toBe(FakeRecorder);
    expect(resolveAudioContextCtor({})).toBeNull();
    expect(resolveAudioContextCtor({ webkitAudioContext: FakeAudioContext })).toBe(FakeAudioContext);
  });
});

// ---- support --------------------------------------------------------------------------------------------------------------------------

describe('support', () => {
  it('is supported only with a recorder that writes a type the server reads', () => {
    expect(rig().engine.supported).toBe(true);
    expect(rig({ recorder: null }).engine.supported).toBe(false);
    FakeRecorder.supported = new Set();
    expect(rig().engine.supported).toBe(false);
  });

  it('an unsupported engine, a consumer other than the captions and a disposed engine hand back an inert subscription', () => {
    const none = rig({ recorder: null });
    expect(none.sub().active).toBe(false);
    const t = rig();
    const commands = t.engine.subscribe({ consumer: 'commands', lang: 'en-US', onResult: () => undefined });
    expect(commands.active).toBe(false);
    expect(FakeRecorder.instances).toHaveLength(0);
    t.engine.dispose();
    expect(t.sub().active).toBe(false);
  });
});

// ---- segments ---------------------------------------------------------------------------------------------------------------------------

describe('segments', () => {
  it('records the call microphone track (no second capture) and sends a finished segment with the caption language', async () => {
    const t = rig();
    const sub = t.sub('it-IT');
    expect(sub.active).toBe(true);
    expect(t.streams).toEqual([[t.mic]]);
    expect(FakeRecorder.instances).toHaveLength(1);
    expect(FakeRecorder.instances[0]?.mimeType).toBe('audio/webm;codecs=opus');
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    const [segment, signal] = t.transcribe.mock.calls[0] as [WhisperSegment, AbortSignal];
    expect(segment.mimeType).toBe('audio/webm');
    expect(segment.language).toBe('it-IT');
    expect(segment.durationMs).toBe(3_000);
    expect(segment.blob.size).toBe(4_096);
    expect(signal.aborted).toBe(false);
    expect(t.results).toEqual([{ text: 'ciao a tutti', final: true, confidence: null, lang: 'it-IT' }]);
    expect(t.mic.stopCalls).toBe(0);
  });

  it('starts the next recorder before it stops the full one: no audio falls between two segments', async () => {
    const t = rig();
    t.sub();
    const first = FakeRecorder.instances[0];
    await oneSegment(t);
    expect(FakeRecorder.instances).toHaveLength(2);
    const second = FakeRecorder.instances[1];
    expect(first?.state).toBe('inactive');
    expect(second?.state).toBe('recording');
    expect(second?.startCalls).toBe(1);
    // the stream is the same one: only ONE stream was made for the whole cycle
    expect(t.streams).toHaveLength(1);
    expect(second?.stream).toBe(first?.stream);
  });

  it('uses the segment length the server advertises, read at every segment', async () => {
    const t = rig({ segmentSeconds: 5 });
    t.sub();
    t.clock.advance(4_999);
    expect(FakeRecorder.instances).toHaveLength(1);
    t.clock.advance(1);
    await settle();
    expect(FakeRecorder.instances).toHaveLength(2);
    t.segmentSeconds.value = 2;
    t.clock.advance(5_000); // the segment that was running keeps the length it started with
    await settle();
    expect(FakeRecorder.instances).toHaveLength(3);
    t.clock.advance(2_000);
    await settle();
    expect(FakeRecorder.instances).toHaveLength(4);
  });

  it('sends the latest language of the subscriptions', async () => {
    const t = rig();
    const sub = t.sub('it-IT');
    sub.setLanguage('en-US');
    await oneSegment(t);
    expect((t.transcribe.mock.calls[0]?.[0] as WhisperSegment).language).toBe('en-US');
    expect(t.results[0]?.lang).toBe('en-US');
  });

  it('leaves the language out when the tag is not a catalogue code', async () => {
    const t = rig();
    t.sub('not a tag');
    await oneSegment(t);
    expect('language' in (t.transcribe.mock.calls[0]?.[0] as WhisperSegment)).toBe(false);
  });

  it('every subscription hears the result', async () => {
    const t = rig();
    t.sub();
    const other: SpeechResult[] = [];
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => other.push(r) });
    await oneSegment(t);
    expect(t.results).toHaveLength(1);
    expect(other).toHaveLength(1);
    expect(FakeRecorder.instances).toHaveLength(2); // one recorder, however many subscriptions
  });

  it('says nothing for an empty text (silence, or a phantom phrase the server filtered)', async () => {
    const t = rig();
    t.transcribe.mockResolvedValue({ text: '  \n ' });
    t.sub();
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.results).toEqual([]);
    expect(t.errors).toEqual([]);
  });
});

// ---- what is not sent --------------------------------------------------------------------------------------------------------------------------

describe('dropping segments', () => {
  it('drops a silent segment (AnalyserNode level under the threshold)', async () => {
    level.value = SPEECH_RMS / 2;
    const t = rig();
    t.sub();
    await oneSegment(t);
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.engine.getStats().dropped.silent).toBe(1);
  });

  it('sends a segment that has enough speech and drops the next one when the speaker went quiet', async () => {
    const t = rig();
    t.sub();
    await oneSegment(t);
    level.value = 0;
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.engine.getStats()).toMatchObject({ sent: 1, dropped: { silent: 1 } });
  });

  it('a short burst of speech under the minimum does not count', async () => {
    const t = rig();
    t.sub();
    level.value = 0;
    t.clock.advance(2_700);
    level.value = 0.1;
    t.clock.advance(SAMPLE_MS * 3); // 150 ms of speech
    level.value = 0;
    t.clock.advance(150);
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.engine.getStats().dropped.silent).toBe(1);
  });

  it('drops a segment that is too small to hold speech', async () => {
    FakeRecorder.bytes = MIN_SEGMENT_BYTES - 1;
    const t = rig();
    t.sub();
    await oneSegment(t);
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.engine.getStats().dropped.small).toBe(1);
  });

  it('a disabled (muted) track yields no segments, even when the level meter would hear noise', async () => {
    const t = rig();
    t.sub();
    t.mic.enabled = false;
    await oneSegment(t);
    t.mic.enabled = true;
    t.mic.muted = true;
    await oneSegment(t);
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.engine.getStats().dropped.silent).toBe(2);
  });

  it('never queues: a segment that ends while a request is in flight is dropped, and the next one is sent after the answer', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    t.transcribe.mockImplementationOnce(() => new Promise<WhisperReply>((resolve) => { answer = resolve; }));
    t.sub();
    await oneSegment(t);
    await oneSegment(t); // the first request is still pending
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.engine.getStats().dropped.busy).toBe(1);
    answer({ text: 'uno' });
    await settle();
    expect(t.results.map((r) => r.text)).toEqual(['uno']);
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('without an audio context the speech check is skipped (size and mute checks remain)', async () => {
    const t = rig({ audio: null });
    t.sub();
    level.value = 0;
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    t.mic.enabled = false;
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
  });

  it('a context the browser keeps suspended does not make every segment look silent', async () => {
    FakeAudioContext.initial = 'suspended';
    level.value = 0;
    const t = rig();
    t.sub();
    expect(FakeAudioContext.instances[0]?.resumed).toBe(1);
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
  });

  it('credits the gap to a late look (a throttled background tab), up to a limit', async () => {
    // a clock whose timers fire once per jump, like a tab that is only woken every few seconds
    let now = 1_000_000;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    const clock = {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        timers.set(++seq, { at: now + ms, fn });
        return seq;
      },
      clearTimeout: (h: unknown) => {
        timers.delete(h as number);
      },
    };
    const transcribe = vi.fn<WhisperTranscribe>(() => Promise.resolve({ text: 'ok' }));
    const engine = new WhisperEngine({ transcribe, segmentSeconds: () => 3, recorder: RecorderCtor, audioContext: AudioCtor, createStream: () => ({}) as MediaStream, clock });
    engine.setMicTrack(asTrack(track()));
    engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: () => undefined });
    now += 3_000;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now && timers.delete(id)) timer.fn(); // each due timer once: ONE look at the level for the whole segment
    }
    await settle();
    expect(transcribe).toHaveBeenCalledTimes(1);
    engine.dispose();
  });
});

// ---- failures ----------------------------------------------------------------------------------------------------------------------------------

const failing = (code: ConstructorParameters<typeof SignalingRequestError>[0], retryAfterMs?: number): SignalingRequestError =>
  new SignalingRequestError(code, code, retryAfterMs === undefined ? undefined : { code, message: code, retryAfterMs });

describe('failures', () => {
  it.each(['transcribe.disabled', 'ai.disabled', 'ai.capability_disabled'] as const)('%s stops the source for good, once, and a new subscription tries again', async (code) => {
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing(code));
    t.sub();
    await oneSegment(t);
    expect(t.errors).toEqual([{ code: 'unavailable', fatal: true }]);
    expect(t.engine.getState()).toMatchObject({ status: 'stopped', failure: 'unavailable' });
    expect(t.clock.pending).toBe(0);
    expect(FakeRecorder.instances.every((r) => r.state === 'inactive')).toBe(true);
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    // a capture that resumes by itself (the microphone came back on air) does not undo the stop...
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: () => undefined });
    expect(t.engine.getState()).toMatchObject({ status: 'stopped', failure: 'unavailable' });
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    // ...only the user's explicit start does
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', restart: true, onResult: () => undefined });
    expect(t.engine.getState().failure).toBeNull();
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('an explicit restart also forgets the count of unreadable segments and of recorder failures', async () => {
    const t = rig();
    t.transcribe.mockRejectedValue(failing('transcribe.bad_audio'));
    t.sub();
    for (let i = 0; i < BAD_AUDIO_LIMIT; i++) await oneSegment(t);
    expect(t.engine.getState().status).toBe('stopped');
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', restart: true, onResult: () => undefined });
    await oneSegment(t); // one more unreadable segment: the count started again from zero
    expect(t.engine.getState().status).toBe('listening');
  });

  it('three unreadable segments in a row mean the server cannot read this browser: the source stops', async () => {
    const t = rig();
    t.transcribe.mockRejectedValue(failing('transcribe.bad_audio'));
    t.sub();
    for (let i = 0; i < BAD_AUDIO_LIMIT; i++) await oneSegment(t, 3);
    expect(t.errors.filter((e) => e.fatal)).toEqual([{ code: 'unavailable', fatal: true }]);
    expect(t.engine.getState().status).toBe('stopped');
  });

  it('an answer in between resets the count of unreadable segments', async () => {
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing('transcribe.bad_audio')).mockRejectedValueOnce(failing('transcribe.bad_audio'));
    t.sub();
    await oneSegment(t);
    await oneSegment(t);
    await oneSegment(t); // answers
    t.transcribe.mockRejectedValueOnce(failing('transcribe.bad_audio')).mockRejectedValueOnce(failing('transcribe.bad_audio'));
    await oneSegment(t);
    await oneSegment(t);
    expect(t.engine.getState().status).toBe('listening');
  });

  it('a rate refusal pauses the segments for its hint, then goes on; one notice only', async () => {
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing('rate.limited', 7_000));
    t.sub();
    await oneSegment(t); // refused at 3 s: paused until 10 s
    await oneSegment(t); // 6 s
    await oneSegment(t); // 9 s
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.engine.getStats().dropped.throttled).toBe(2);
    expect(t.errors).toEqual([{ code: 'rate-limited', fatal: false }]);
    await oneSegment(t); // 12 s
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('a pause without a hint is DEFAULT_PAUSE_MS', async () => {
    expect(DEFAULT_PAUSE_MS).toBe(5_000);
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing('server.busy'));
    t.sub();
    await oneSegment(t); // refused at 3 s: paused until 8 s
    await oneSegment(t); // 6 s: dropped
    expect(t.engine.getStats().dropped.throttled).toBe(1);
    await oneSegment(t); // 9 s: sent
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('a hint is capped at MAX_PAUSE_MS', async () => {
    expect(MAX_PAUSE_MS).toBe(30_000);
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing('rate.limited', 3_600_000));
    t.sub();
    await oneSegment(t); // refused at 3 s: paused until 33 s, not for an hour
    for (let i = 0; i < 9; i++) await oneSegment(t); // up to 30 s
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    await oneSegment(t); // 33 s
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('notices of a failing service are limited to one per 8 s', async () => {
    const t = rig();
    t.transcribe.mockRejectedValue(failing('internal'));
    t.sub();
    await oneSegment(t); // 3 s: notice
    await oneSegment(t); // 6 s: swallowed
    expect(t.errors).toEqual([{ code: 'service-error', fatal: false }]);
    await oneSegment(t); // 9 s: still inside 8 s of the first notice (3 s -> 11 s)
    expect(t.errors).toHaveLength(1);
    await oneSegment(t); // 12 s
    expect(t.errors).toHaveLength(2);
    expect(ERROR_NOTICE_INTERVAL_MS).toBe(8_000);
    expect(t.engine.getState().status).toBe('listening'); // it keeps trying
  });

  it('a socket that is down or a request that timed out is a network notice, not a failure', async () => {
    const t = rig();
    t.transcribe.mockRejectedValueOnce(failing('client.disconnected'));
    t.sub();
    await oneSegment(t);
    expect(t.errors).toEqual([{ code: 'network', fatal: false }]);
    t.transcribe.mockRejectedValueOnce(new TypeError('boom')); // anything that is not a coded error
    await oneSegment(t, 9);
    expect(t.errors.map((e) => e.code)).toEqual(['network', 'network']);
  });

  it('a transcriber that throws synchronously is a failure of that segment, not of the engine', async () => {
    const t = rig();
    t.transcribe.mockImplementationOnce(() => {
      throw new Error('sync');
    });
    t.sub();
    await oneSegment(t);
    expect(t.engine.getState().status).toBe('listening');
    expect(t.errors).toEqual([{ code: 'network', fatal: false }]);
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(2);
  });

  it('a subscriber that throws does not break the others or the engine', async () => {
    const t = rig();
    t.engine.subscribe({
      consumer: 'captions',
      lang: 'it-IT',
      onResult: () => {
        throw new Error('consumer bug');
      },
    });
    t.sub();
    await oneSegment(t);
    expect(t.results).toHaveLength(1);
  });
});

// ---- recorder trouble ---------------------------------------------------------------------------------------------------------------------------

describe('recorder', () => {
  it('a recorder that stops by itself is started again after a short delay, and its audio is judged', async () => {
    const t = rig();
    t.sub();
    t.clock.advance(1_000);
    FakeRecorder.instances[0]?.endByItself();
    await settle();
    expect(FakeRecorder.instances).toHaveLength(1);
    t.clock.advance(RESTART_DELAY_MS);
    expect(FakeRecorder.instances).toHaveLength(2);
    expect(FakeRecorder.instances[1]?.state).toBe('recording');
  });

  it('a track that has ended is not recorded again until a new one is set', async () => {
    const t = rig();
    t.sub();
    t.mic.readyState = 'ended';
    FakeRecorder.instances[0]?.endByItself();
    t.clock.advance(5_000);
    await settle();
    expect(FakeRecorder.instances).toHaveLength(1);
    expect(t.engine.getState().status).toBe('waiting');
    const next = track();
    t.engine.setMicTrack(asTrack(next));
    expect(FakeRecorder.instances).toHaveLength(2);
    expect(t.streams.at(-1)).toEqual([next]);
  });

  it('gives up after repeated recorder errors: fatal, once', async () => {
    const t = rig();
    t.sub();
    for (let i = 0; i < RECORDER_FAILURE_LIMIT; i++) {
      FakeRecorder.instances.at(-1)?.fail();
      t.clock.advance(RESTART_DELAY_MS);
      await settle();
    }
    expect(t.errors).toEqual([{ code: 'unavailable', fatal: true }]);
    expect(t.engine.getState().status).toBe('stopped');
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it('a recorder that cannot start (the constructor or start throws) is a recorder failure', async () => {
    FakeRecorder.startError = new Error('NotSupportedError');
    const t = rig();
    t.sub();
    for (let i = 0; i < RECORDER_FAILURE_LIMIT; i++) {
      t.clock.advance(RESTART_DELAY_MS);
      await settle();
    }
    expect(t.errors).toEqual([{ code: 'unavailable', fatal: true }]);
  });
});

// ---- the microphone track ------------------------------------------------------------------------------------------------------------------------

describe('microphone track', () => {
  it('waits for a track and starts when it arrives', () => {
    const t = rig();
    t.engine.setMicTrack(null);
    t.sub();
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(t.engine.getState().status).toBe('waiting');
    t.engine.setMicTrack(asTrack(t.mic));
    expect(FakeRecorder.instances).toHaveLength(1);
    expect(t.engine.getState().status).toBe('listening');
  });

  it('a new track (noise suppression, device change) keeps what was recorded and continues on the new one', async () => {
    const t = rig();
    t.sub();
    t.clock.advance(2_000);
    const next = track();
    t.engine.setMicTrack(asTrack(next));
    await settle();
    // the segment of the old track was judged and sent; the new recorder runs on a stream of the new track
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect((t.transcribe.mock.calls[0]?.[0] as WhisperSegment).durationMs).toBe(2_000);
    expect(FakeRecorder.instances).toHaveLength(2);
    expect(t.streams.at(-1)).toEqual([next]);
    expect(FakeAudioContext.instances).toHaveLength(1); // the context is reused
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(2);
    expect(t.mic.stopCalls + next.stopCalls).toBe(0);
  });

  it('a swap right after a segment began leaves a too short piece that is not sent', async () => {
    const t = rig();
    t.sub();
    t.clock.advance(200);
    t.engine.setMicTrack(asTrack(track()));
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.engine.getStats().dropped.short).toBe(1);
  });

  it('losing the track (null) stops the cycle but keeps the subscription', async () => {
    const t = rig();
    t.sub();
    t.engine.setMicTrack(null);
    await settle();
    expect(FakeRecorder.instances.every((r) => r.state === 'inactive')).toBe(true);
    expect(t.clock.pending).toBe(0);
    expect(t.engine.getState().status).toBe('waiting');
  });
});

// ---- lifetime ------------------------------------------------------------------------------------------------------------------------------------

describe('lifetime', () => {
  it('the last release stops the recorder, the timers and the meter, and never stops the call track', async () => {
    const t = rig();
    const a = t.sub();
    const b = t.sub();
    a.release();
    expect(FakeRecorder.instances[0]?.state).toBe('recording'); // one subscription left
    b.release();
    expect(FakeRecorder.instances[0]?.state).toBe('inactive');
    expect(t.clock.pending).toBe(0);
    expect(FakeAudioContext.instances[0]?.sources.every((s) => s.disconnected)).toBe(true);
    expect(t.mic.stopCalls).toBe(0);
    expect(t.engine.getState().status).toBe('idle');
    t.clock.advance(60_000);
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    a.release(); // idempotent
  });

  it('what a released recorder had heard is thrown away, not sent', async () => {
    const t = rig();
    const sub = t.sub();
    t.clock.advance(2_900);
    sub.release();
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it('a request in flight is aborted by the last release and its late answer is ignored', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    let signal: AbortSignal | undefined;
    t.transcribe.mockImplementationOnce((_s, sig) => {
      signal = sig;
      return new Promise<WhisperReply>((resolve) => { answer = resolve; });
    });
    const sub = t.sub();
    await oneSegment(t);
    sub.release();
    expect(signal?.aborted).toBe(true);
    answer({ text: 'too late' });
    await settle();
    expect(t.results).toEqual([]);
  });

  it('a new subscription after a release records again, with a fresh request budget', async () => {
    const t = rig();
    t.sub().release();
    t.sub();
    await oneSegment(t);
    expect(t.transcribe).toHaveBeenCalledTimes(1);
  });

  it('dispose stops everything, aborts the request, closes the audio context and ignores later calls', async () => {
    const t = rig();
    let signal: AbortSignal | undefined;
    t.transcribe.mockImplementationOnce((_s, sig) => {
      signal = sig;
      return new Promise<WhisperReply>(() => undefined);
    });
    t.sub();
    await oneSegment(t);
    t.engine.dispose();
    expect(signal?.aborted).toBe(true);
    expect(FakeRecorder.instances.every((r) => r.state === 'inactive')).toBe(true);
    expect(t.clock.pending).toBe(0);
    expect(FakeAudioContext.instances[0]?.closed).toBe(true);
    t.engine.setMicTrack(asTrack(track()));
    expect(FakeRecorder.instances).toHaveLength(2);
    t.engine.dispose();
    expect(t.mic.stopCalls).toBe(0);
  });

  it('the same engine keeps one audio context across mute and unmute (made in a gesture, idle in between)', async () => {
    const t = rig();
    t.sub().release();
    t.sub().release();
    t.sub();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]?.suspended).toBeGreaterThanOrEqual(1);
    await settle();
  });
});

// ---- a microphone that goes out of air (flush) ------------------------------------------------------------------------------------------------

describe('release with flush', () => {
  it('closes the segment recorded so far, sends it and still delivers its answer to the released subscription', async () => {
    const t = rig();
    const sub = t.sub('it-IT');
    t.clock.advance(1_500);
    sub.release({ flush: true });
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect((t.transcribe.mock.calls[0]?.[0] as WhisperSegment).durationMs).toBe(1_500);
    expect(t.results.map((r) => r.text)).toEqual(['ciao a tutti']);
    // the cycle is over all the same: recorder, timers, meter
    expect(FakeRecorder.instances.every((r) => r.state === 'inactive')).toBe(true);
    expect(t.clock.pending).toBe(0);
    expect(t.engine.getState().status).toBe('idle');
    // and the released subscription hears nothing more
    const later: SpeechResult[] = [];
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => later.push(r) });
    await oneSegment(t);
    expect(later).toHaveLength(1);
    expect(t.results).toHaveLength(1);
  });

  it('works when the stop event of the recorder comes later (a real browser)', async () => {
    FakeRecorder.deferStop = true;
    const t = rig();
    const sub = t.sub();
    t.clock.advance(1_500);
    sub.release({ flush: true });
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled(); // the segment is not closed yet
    FakeRecorder.instances[0]?.finishStop();
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.results).toHaveLength(1);
  });

  it('the last stretch is judged like any segment: silent, too short or too small is not sent', async () => {
    const t = rig();
    level.value = 0;
    const silent = t.sub();
    t.clock.advance(1_500);
    silent.release({ flush: true });
    await settle();
    expect(t.engine.getStats().dropped.silent).toBe(1);
    level.value = 0.1;
    const brief = t.sub();
    t.clock.advance(200);
    brief.release({ flush: true });
    await settle();
    expect(t.engine.getStats().dropped.short).toBe(1);
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.results).toEqual([]);
  });

  it('a muted track is not flushed: nothing was heard', async () => {
    const t = rig();
    const sub = t.sub();
    t.mic.enabled = false;
    t.clock.advance(1_500);
    sub.release({ flush: true });
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it('with another subscription left the recording goes on and nothing is flushed', async () => {
    const t = rig();
    const a = t.sub();
    t.sub();
    t.clock.advance(1_500);
    a.release({ flush: true });
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(FakeRecorder.instances[0]?.state).toBe('recording');
  });

  it('while a request is in flight the flushed segment is dropped, and the answer of the one in flight reaches the released subscription', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    t.transcribe.mockImplementationOnce(() => new Promise<WhisperReply>((resolve) => { answer = resolve; }));
    const sub = t.sub();
    await oneSegment(t);
    t.clock.advance(1_500);
    sub.release({ flush: true });
    await settle();
    expect(t.engine.getStats().dropped.busy).toBe(1);
    answer({ text: 'ultima frase' });
    await settle();
    expect(t.results.map((r) => r.text)).toEqual(['ultima frase']);
  });

  it('a plain release (stop, leaving the room) still throws the segment away and aborts the request', async () => {
    const t = rig();
    const sub = t.sub();
    t.clock.advance(1_500);
    sub.release();
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.results).toEqual([]);
  });

  it('dispose after a flush drops the pending answer', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    t.transcribe.mockImplementationOnce(() => new Promise<WhisperReply>((resolve) => { answer = resolve; }));
    const sub = t.sub();
    t.clock.advance(1_500);
    sub.release({ flush: true });
    await settle();
    t.engine.dispose();
    answer({ text: 'late' });
    await settle();
    expect(t.results).toEqual([]);
  });
});

// ---- the transport -------------------------------------------------------------------------------------------------------------------------------

describe('createWhisperTranscriber', () => {
  const segment = (bytes: number, extra: Partial<WhisperSegment> = {}): WhisperSegment => ({
    blob: new Blob([new Uint8Array(bytes).fill(7)], { type: 'audio/webm' }),
    mimeType: 'audio/webm',
    durationMs: 3_000,
    ...extra,
  });
  const signal = (): AbortSignal => new AbortController().signal;

  function build(over: { auth?: string | undefined; fetch?: typeof fetch; ack?: unknown } = {}) {
    const request = vi.fn<(type: string, payload: unknown) => Promise<unknown>>(() => Promise.resolve({ kind: 'ack', result: 'ack' in over ? over.ack : { text: 'ciao', language: 'it' } }));
    const clock = new FakeClock();
    const fetchFn = vi.fn<typeof fetch>(over.fetch ?? (() => Promise.resolve(Response.json({ text: 'lungo', language: 'it', filtered: false }))));
    const transcribe = createWhisperTranscriber({
      client: { request } as never,
      authorization: () => ('auth' in over ? over.auth : 'Bearer tok.en'),
      fetch: fetchFn,
      clock,
    });
    return { request, fetchFn, transcribe, clock };
  }

  it('sends a short segment as transcribe.request with the base64 audio', async () => {
    const t = build();
    const reply = await t.transcribe(segment(300, { language: 'it-IT' }), signal());
    expect(reply).toEqual({ text: 'ciao' });
    expect(t.fetchFn).not.toHaveBeenCalled();
    const [type, payload] = t.request.mock.calls[0] ?? [];
    expect(type).toBe('transcribe.request');
    expect(payload).toEqual({ audio: bytesToBase64(new Uint8Array(300).fill(7)), mimeType: 'audio/webm', durationMs: 3_000, language: 'it-IT' });
  });

  it('leaves the language out of the request when there is none', async () => {
    const t = build();
    await t.transcribe(segment(300), signal());
    expect('language' in (t.request.mock.calls[0]?.[1] as object)).toBe(false);
  });

  it('an ack without a result is an internal error', async () => {
    const t = build({ ack: undefined });
    await expect(t.transcribe(segment(300), signal())).rejects.toMatchObject({ code: 'internal' });
  });

  it('a refusal of the socket request reaches the engine as it is', async () => {
    const t = build();
    t.request.mockRejectedValueOnce(new SignalingRequestError('transcribe.disabled', 'x'));
    await expect(t.transcribe(segment(300), signal())).rejects.toMatchObject({ code: 'transcribe.disabled' });
  });

  it('does not send when the engine already gave the request up while the audio was being read', async () => {
    const t = build();
    const abort = new AbortController();
    const promise = t.transcribe(segment(300), abort.signal);
    abort.abort();
    await expect(promise).rejects.toMatchObject({ code: 'client.disconnected' });
    expect(t.request).not.toHaveBeenCalled();
  });

  it('sends a segment over the frame limit as multipart REST with the api token', async () => {
    const t = build();
    const reply = await t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1, { language: 'en-US' }), signal());
    expect(reply).toEqual({ text: 'lungo' });
    expect(t.request).not.toHaveBeenCalled();
    const [url, init] = t.fetchFn.mock.calls[0] ?? [];
    expect(url).toBe('/api/v1/ai/transcribe');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ Authorization: 'Bearer tok.en' });
    expect(init?.credentials).toBe('same-origin');
    const form = init?.body as FormData;
    const file = form.get('file') as File;
    expect(file.name).toBe('segment.webm');
    expect(file.size).toBe(WS_AUDIO_MAX_BYTES + 1);
    expect(form.get('language')).toBe('en-US');
    expect(t.clock.pending).toBe(0); // the deadline timer is gone
  });

  it('REST without a session token is unauthorized, without touching the network', async () => {
    const t = build({ auth: undefined });
    await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code: 'auth.unauthorized' });
    expect(t.fetchFn).not.toHaveBeenCalled();
  });

  it('maps a REST error body to its code and retry hint', async () => {
    const t = build({
      fetch: () => Promise.resolve(Response.json({ code: 'rate.limited', message: 'slow down', details: { retryAfterMs: 4_000 } }, { status: 429 })),
    });
    const error = (await t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal()).catch((e: unknown) => e)) as SignalingRequestError;
    expect(error).toBeInstanceOf(SignalingRequestError);
    expect(error.code).toBe('rate.limited');
    expect(error.detail?.retryAfterMs).toBe(4_000);
  });

  it.each([
    [401, 'auth.unauthorized'],
    [403, 'auth.forbidden'],
    [413, 'transcribe.bad_audio'],
    [415, 'transcribe.bad_audio'],
    [429, 'rate.limited'],
    [503, 'server.busy'],
    [500, 'internal'],
  ] as const)('a REST %i without a usable body is %s', async (status, code) => {
    const t = build({ fetch: () => Promise.resolve(new Response('<html>', { status })) });
    await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code });
  });

  it('a code that is not in the registry falls back to the status', async () => {
    const t = build({ fetch: () => Promise.resolve(Response.json({ code: 'made.up' }, { status: 503 })) });
    await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code: 'server.busy' });
  });

  it('a REST answer that is not {text} is an internal error', async () => {
    for (const body of [{ nope: 1 }, { text: 5 }, null]) {
      const t = build({ fetch: () => Promise.resolve(Response.json(body)) });
      await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code: 'internal' });
    }
    const t = build({ fetch: () => Promise.resolve(new Response('not json')) });
    await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code: 'internal' });
  });

  it('a network failure of the REST call is a timeout-class error; an abort by the engine is a disconnection', async () => {
    const t = build({ fetch: () => Promise.reject(new TypeError('Failed to fetch')) });
    await expect(t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal())).rejects.toMatchObject({ code: 'client.timeout' });
    const abort = new AbortController();
    const u = build({
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
        }),
    });
    const pending = u.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'client.disconnected' });
    expect(u.clock.pending).toBe(0);
  });

  it('the REST call is given up at its deadline', async () => {
    let aborted = false;
    const t = build({
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const pending = t.transcribe(segment(WS_AUDIO_MAX_BYTES + 1), signal());
    const caught = pending.catch((e: unknown) => e);
    await settle();
    t.clock.advance(35_000);
    expect(aborted).toBe(true);
    expect(await caught).toMatchObject({ code: 'client.timeout' });
  });
});

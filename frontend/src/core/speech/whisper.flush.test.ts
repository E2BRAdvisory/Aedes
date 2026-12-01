// P5-T15 (review rounds 2 and 3): the segment that a mute flushes, with the real controller over the real engine, and its cancellation.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventBus } from '../events/EventBus';
import { FakeClock, settle } from '../webrtc/testing/FakePeerConnection';
import { CaptionsController } from './captions';
import { SpeechEngine } from './SpeechEngine';
import { WhisperEngine, type AudioContextCtorLike, type RecorderCtorLike, type WhisperReply, type WhisperTranscribe } from './whisper';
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

function setup() {
  const clock = new FakeClock();
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  let resolveReq: ((r: WhisperReply) => void) | null = null;
  const transcribe = vi.fn(() => new Promise<WhisperReply>((res) => { resolveReq = res; }));
  const whisper = new WhisperEngine({ transcribe, recorder: RecorderCtor, audioContext: AudioCtor, createStream: (t) => ({ t }) as unknown as MediaStream, clock, segmentSeconds: () => 3 });
  const mic = track();
  whisper.setMicTrack(asTrack(mic));
  const env = { onAir: true, sealed: false };
  const lines: string[] = [];
  bus.on('dc.speech', (p) => lines.push(p.speech.text));
  const ctl = new CaptionsController({
    bus, mux: { on: () => () => undefined, send: () => Promise.resolve(), fallbackActive: () => false } as never,
    client: { request: () => Promise.resolve({ kind: 'ack' }), send: () => true } as never,
    env: { selfId: () => 'me', peers: () => [], isPresenter: () => false, micWanted: () => true, micOnAir: () => env.onAir, whisperEnabled: () => true, sealed: () => env.sealed },
    sink: () => undefined, engine: new SpeechEngine({ recognizer: null, clock }), whisper, clock,
  });
  const setMic = (on: boolean) => { mic.enabled = on; env.onAir = on; bus.emit('media.local' as never, { role: 'mic', enabled: on } as never); };
  return { clock, bus, whisper, ctl, mic, env, lines, transcribe, setMic, answer: (t: string) => resolveReq?.({ text: t }) };
}


beforeEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.deferStop = false;
  level.value = 0.1;
  FakeAudioContext.instances = [];
});

describe('the segment flushed by a mute', () => {
  it('is shown once when the microphone comes back before the answer arrives (quick push-to-talk re-press)', async () => {
    const t = setup();
    expect(t.ctl.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    t.setMic(true);
    await settle();
    t.answer('ciao');
    await settle();
    expect(t.lines).toEqual(['ciao']);
  });

  it('is shown once when it is answered while the capture is paused, and a later answer for nothing is not shown', async () => {
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    await settle();
    t.answer('ciao');
    await settle();
    expect(t.lines).toEqual(['ciao']);
  });

  it('a controller that ignores results of a stale subscription (not the live one, not the drained one)', async () => {
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.setMic(false);
    t.setMic(true);
    t.setMic(false);
    t.setMic(true);
    // two mute/unmute cycles later the engine still delivers each result at most once
    t.clock.advance(3000);
    await settle();
    t.answer('uno');
    await settle();
    expect(t.lines).toEqual(['uno']);
  });

  it('is not sent when the captions are stopped before the recorder\'s stop event arrives', async () => {
    FakeRecorder.deferStop = true;
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    t.ctl.stopLocal();
    for (const r of FakeRecorder.instances) if (r.onstop) r.finishStop();
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(0);
    expect(t.lines).toEqual([]);
  });

  it('is not sent when the room key turns on before the stop event arrives', async () => {
    FakeRecorder.deferStop = true;
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    t.env.sealed = true;
    t.ctl.sealedChanged();
    for (const r of FakeRecorder.instances) if (r.onstop) r.finishStop();
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(0);
  });

  it('is not shown when the key turns on while its request is in flight, and the request is aborted', async () => {
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    await settle();
    const signal = (t.transcribe.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    t.env.sealed = true;
    t.ctl.sealedChanged();
    expect(signal.aborted).toBe(true);
    t.answer('ciao');
    await settle();
    expect(t.lines).toEqual([]);
  });

  it('is not shown after a stop either (the answer was already on its way)', async () => {
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    await settle();
    t.ctl.stopLocal();
    t.answer('ciao');
    await settle();
    expect(t.lines).toEqual([]);
  });

  it('a cancelled drain does not stop a new capture from working', async () => {
    FakeRecorder.deferStop = true;
    const t = setup();
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(1500);
    await settle();
    t.setMic(false);
    t.ctl.stopLocal();
    for (const r of FakeRecorder.instances) if (r.onstop) r.finishStop();
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    FakeRecorder.deferStop = false;
    t.setMic(true);
    t.ctl.startLocal('it-IT', { engine: 'whisper' });
    t.clock.advance(3000);
    await settle();
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    t.answer('nuova');
    await settle();
    expect(t.lines).toEqual(['nuova']);
  });
});

describe('WhisperEngine: draining subscriptions', () => {
  const rig = () => {
    const clock = new FakeClock();
    const transcribe = vi.fn<WhisperTranscribe>(() => Promise.resolve({ text: 'ok' }));
    const engine = new WhisperEngine({ transcribe, recorder: RecorderCtor, audioContext: null, createStream: () => ({}) as MediaStream, clock, segmentSeconds: () => 3 });
    engine.setMicTrack(asTrack(track()));
    return { clock, transcribe, engine };
  };

  it('a new subscription takes the answer of the flushed segment: the released one hears nothing', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    t.transcribe.mockImplementationOnce(() => new Promise<WhisperReply>((resolve) => { answer = resolve; }));
    const heardOld: string[] = [];
    const heardNew: string[] = [];
    const old = t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => heardOld.push(r.text) });
    t.clock.advance(1500);
    old.release({ flush: true });
    await settle();
    t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => heardNew.push(r.text) });
    answer({ text: 'ciao' });
    await settle();
    expect(heardOld).toEqual([]);
    expect(heardNew).toEqual(['ciao']);
  });

  it('release({flush:false}) on a drained subscription cancels the drain: the closing segment is not sent', async () => {
    FakeRecorder.deferStop = true;
    const t = rig();
    const heard: string[] = [];
    const sub = t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => heard.push(r.text) });
    t.clock.advance(1500);
    sub.release({ flush: true });
    sub.release({ flush: false });
    FakeRecorder.instances[0]?.finishStop();
    await settle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });

  it('a cancelled drain aborts the request in flight and drops its answer; a plain second release does nothing', async () => {
    const t = rig();
    let answer: (r: WhisperReply) => void = () => undefined;
    let signal: AbortSignal | undefined;
    t.transcribe.mockImplementationOnce((_s, sig) => {
      signal = sig;
      return new Promise<WhisperReply>((resolve) => { answer = resolve; });
    });
    const heard: string[] = [];
    const sub = t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: (r) => heard.push(r.text) });
    t.clock.advance(1500);
    sub.release({ flush: true });
    await settle();
    sub.release(); // nothing: it was released already
    expect(signal?.aborted).toBe(false);
    sub.release({ flush: false });
    expect(signal?.aborted).toBe(true);
    answer({ text: 'late' });
    await settle();
    expect(heard).toEqual([]);
  });

  it('with a live subscription around, cancelling a drain leaves the recording alone', () => {
    const t = rig();
    const sub = t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: () => undefined });
    const other = t.engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: () => undefined });
    sub.release({ flush: true }); // another subscription is live: a plain release, nothing drains
    sub.release({ flush: false });
    expect(FakeRecorder.instances[0]?.state).toBe('recording');
    other.release();
  });
});

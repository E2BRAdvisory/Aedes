/** Fakes of `MediaRecorder`, the audio mixer and the recording sink (tests only). */
import { FakeStream, FakeTrack } from '../../testing/fakes';
import type { MediaRecorderLike, RecordingMixer } from '../Recorder';
import type { RecordingSink, SaveResult } from '../sinks';

export class FakeRecorder implements MediaRecorderLike {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  started: number | undefined;
  /** Never report `stop` (a broken recorder). */
  silentStop = false;
  startError: Error | null = null;
  constructor(
    readonly stream: MediaStream,
    readonly options: { mimeType?: string },
  ) {
    this.mimeType = options.mimeType ?? '';
  }
  start(timeslice?: number): void {
    if (this.startError !== null) throw this.startError;
    this.started = timeslice;
    this.state = 'recording';
  }
  pause(): void {
    this.state = 'paused';
  }
  resume(): void {
    this.state = 'recording';
  }
  stop(): void {
    this.state = 'inactive';
    if (this.silentStop) return;
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(['last']) });
      this.onstop?.();
    });
  }
  chunk(text = 'x'): void {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
  /** The browser stops by itself (every track ended). */
  browserStop(): void {
    this.state = 'inactive';
    this.onstop?.();
  }
}

export class FakeMixer implements RecordingMixer {
  readonly keys = new Set<string>();
  readonly streams = new Map<string, MediaStream>();
  readonly track = new FakeTrack('audio', 'mixed');
  disposed = false;
  get stream(): MediaStream {
    return new FakeStream([this.track]).asStream();
  }
  add(key: string, stream: MediaStream): boolean {
    if (stream.getAudioTracks().length === 0) return false;
    this.keys.add(key);
    this.streams.set(key, stream);
    return true;
  }
  remove(key: string): void {
    this.keys.delete(key);
    this.streams.delete(key);
  }
  dispose(): void {
    this.disposed = true;
    this.keys.clear();
    this.streams.clear();
    this.track.stop();
  }
}

export class FakeSink implements RecordingSink {
  readonly mode: 'disk' | 'download' = 'disk';
  readonly writes: string[] = [];
  finishedWith: number | null = null;
  aborted = false;
  writeError: Error | null = null;
  finishError: Error | null = null;
  gate: Promise<void> | null = null;
  async write(chunk: Blob): Promise<void> {
    if (this.writeError !== null) throw this.writeError;
    this.writes.push(await chunk.text());
  }
  async finish(durationMs: number): Promise<SaveResult> {
    if (this.gate !== null) await this.gate;
    if (this.finishError !== null) throw this.finishError;
    this.finishedWith = durationMs;
    return { mode: this.mode, fileName: 'f.webm', bytes: this.writes.join('').length, durationFixed: true };
  }
  abort(): Promise<void> {
    this.aborted = true;
    return Promise.resolve();
  }
}

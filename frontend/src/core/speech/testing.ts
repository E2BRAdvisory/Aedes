/**
 * Test doubles of the Web Speech recogniser (shared by the engine, captions and facade tests). Not shipped: only tests import it.
 */
import type { RecognitionErrorLike, RecognitionEventLike, RecognizerCtor, RecognizerLike } from './SpeechEngine';

export class FakeRecognizer implements RecognizerLike {
  static instances: FakeRecognizer[] = [];
  static reset(): void {
    FakeRecognizer.instances = [];
  }

  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: ((ev: unknown) => void) | null = null;
  onend: ((ev: unknown) => void) | null = null;
  onerror: ((ev: RecognitionErrorLike) => void) | null = null;
  onresult: ((ev: RecognitionEventLike) => void) | null = null;

  running = false;
  startCalls = 0;
  abortCalls = 0;
  stopCalls = 0;
  /** Languages the recogniser started with, in order. */
  langs: string[] = [];
  /** Real browsers end an aborted session asynchronously; tests that care set this and call `finishAbort()`. */
  asyncAbort = false;
  /** The next `start()` throws this. */
  startError: Error | null = null;
  private abortPending = false;

  constructor() {
    FakeRecognizer.instances.push(this);
  }

  start(): void {
    this.startCalls++;
    if (this.startError !== null) {
      const e = this.startError;
      this.startError = null;
      throw e;
    }
    if (this.running) {
      const e = new Error('already started');
      e.name = 'InvalidStateError';
      throw e;
    }
    this.running = true;
    this.langs.push(this.lang);
    this.onstart?.({});
  }
  stop(): void {
    this.stopCalls++;
  }
  abort(): void {
    this.abortCalls++;
    if (!this.running) return;
    if (this.asyncAbort) {
      this.abortPending = true;
      return;
    }
    this.finishAbort();
  }
  finishAbort(): void {
    this.abortPending = false;
    this.error('aborted');
    this.end();
  }
  get aborting(): boolean {
    return this.abortPending;
  }

  // ---- what the browser does ---------------------------------------------------------------------------------------------

  /** `parts`: `[text, isFinal]` pairs appended after `index` earlier results. */
  result(parts: readonly (readonly [string, boolean])[], resultIndex = 0, confidence = 0.9): void {
    const results = parts.map(([transcript, isFinal]) => Object.assign([{ transcript, confidence }], { isFinal }));
    const list = Object.assign(Array<unknown>(resultIndex).fill(undefined).concat(results), {});
    this.onresult?.({ resultIndex, results: list as unknown as RecognitionEventLike['results'] });
  }
  error(code: string): void {
    this.onerror?.({ error: code });
  }
  end(): void {
    this.running = false;
    this.onend?.({});
  }
}

/** A constructor for the engine whose instances are recorded in `FakeRecognizer.instances`. */
export const FakeRecognizerCtor: RecognizerCtor = FakeRecognizer;

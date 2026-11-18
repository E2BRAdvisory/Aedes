/**
 * RNNoise processing core, free of any AudioWorklet global so that it is unit-testable as plain classes.
 *
 * WASM ABI used (module built by Emscripten, see `public/rnnoise.wasm.provenance.txt`):
 *   imports   env.__assert_fail, env.emscripten_resize_heap, wasi_snapshot_preview1.fd_write  (we supply minimal ones)
 *   exports   memory, malloc, free, emscripten_stack_init (optional), __wasm_call_ctors (optional),
 *             rnnoise_get_frame_size() -> 480, rnnoise_create(model = 0) -> state,
 *             rnnoise_process_frame(state, out_ptr, in_ptr) -> vad in [0, 1], rnnoise_destroy(state)
 *   audio     mono, 48 kHz, frames of 480 float32 samples in the 16-bit PCM scale (+-32768), NOT +-1.
 *
 * Audio path guarantees: no allocation per render quantum or per frame (rings and frame buffer are preallocated, the
 * WASM views are cached and rebuilt only when the memory buffer is replaced), no `console`.
 */
import { parseMainMessage, RNNOISE_FRAME_SIZE, type WorkletToMain } from './protocol';

const PCM_SCALE = 32768;
const INV_PCM_SCALE = 1 / PCM_SCALE;

/** NaN and +-Infinity become 0 (`v - v` is 0 only for finite numbers). */
export function sanitizeSample(v: number): number {
  return v - v === 0 ? v : 0;
}

/** Fixed-capacity FIFO of floats; `push` and `shift` never allocate. */
export class FloatRing {
  private readonly buf: Float32Array;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    this.buf = new Float32Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  /** Returns false (and drops the sample) when full. */
  push(v: number): boolean {
    if (this.count === this.capacity) return false;
    let tail = this.head + this.count;
    if (tail >= this.capacity) tail -= this.capacity;
    this.buf[tail] = v;
    this.count++;
    return true;
  }

  /** Oldest sample, or 0 when empty. */
  shift(): number {
    if (this.count === 0) return 0;
    const v = this.buf[this.head] ?? 0;
    this.head++;
    if (this.head === this.capacity) this.head = 0;
    this.count--;
    return v;
  }
}

export interface RnnoiseEngine {
  readonly frameSize: number;
  /** In place: `frame` (frameSize samples, +-32768 scale) is replaced by the denoised frame. Returns the VAD probability. */
  process(frame: Float32Array): number;
  destroy(): void;
}

interface RnnoiseExports {
  memory: WebAssembly.Memory;
  malloc(n: number): number;
  free(p: number): void;
  rnnoise_get_frame_size(): number;
  rnnoise_create(model: number): number;
  rnnoise_process_frame(state: number, out: number, input: number): number;
  rnnoise_destroy(state: number): void;
  emscripten_stack_init?: () => void;
  __wasm_call_ctors?: () => void;
}

const REQUIRED_FUNCTIONS = ['malloc', 'free', 'rnnoise_get_frame_size', 'rnnoise_create', 'rnnoise_process_frame', 'rnnoise_destroy'] as const;

function readExports(raw: WebAssembly.Exports): RnnoiseExports {
  const e = raw as Record<string, unknown>;
  if (!(e['memory'] instanceof WebAssembly.Memory)) throw new Error('rnnoise: module has no memory export');
  for (const name of REQUIRED_FUNCTIONS) {
    if (typeof e[name] !== 'function') throw new Error(`rnnoise: missing export ${name}`);
  }
  return e as unknown as RnnoiseExports;
}

/**
 * Compile and instantiate the module SYNCHRONOUSLY (allowed in workers and worklets, not on the main thread). Throws on
 * malformed bytes, a missing export or a frame size other than 480.
 */
export function instantiateRnnoise(bytes: BufferSource): RnnoiseEngine {
  const imports: WebAssembly.Imports = {
    env: {
      __assert_fail: (): never => {
        throw new Error('rnnoise: wasm assertion failed');
      },
      emscripten_resize_heap: (): number => 0, // the heap never grows: everything is allocated once
    },
    wasi_snapshot_preview1: { fd_write: (): number => 0 },
  };
  const module = new WebAssembly.Module(bytes);
  const exp = readExports(new WebAssembly.Instance(module, imports).exports);
  exp.emscripten_stack_init?.();
  exp.__wasm_call_ctors?.();
  const frameSize = exp.rnnoise_get_frame_size();
  if (frameSize !== RNNOISE_FRAME_SIZE) throw new Error(`rnnoise: unexpected frame size ${String(frameSize)}`);

  const state = exp.rnnoise_create(0);
  const inPtr = exp.malloc(frameSize * 4);
  const outPtr = exp.malloc(frameSize * 4);
  if (state === 0 || inPtr === 0 || outPtr === 0) {
    if (state !== 0) exp.rnnoise_destroy(state);
    if (inPtr !== 0) exp.free(inPtr);
    if (outPtr !== 0) exp.free(outPtr);
    throw new Error('rnnoise: allocation failed');
  }
  let buffer = exp.memory.buffer;
  let inView = new Float32Array(buffer, inPtr, frameSize);
  let outView = new Float32Array(buffer, outPtr, frameSize);
  let destroyed = false;
  return {
    frameSize,
    process(frame: Float32Array): number {
      if (destroyed) return 0;
      if (exp.memory.buffer !== buffer) {
        buffer = exp.memory.buffer; // memory grew (never expected): re-create the views once
        inView = new Float32Array(buffer, inPtr, frameSize);
        outView = new Float32Array(buffer, outPtr, frameSize);
      }
      inView.set(frame);
      const vad = exp.rnnoise_process_frame(state, outPtr, inPtr);
      frame.set(outView);
      return vad;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      exp.rnnoise_destroy(state);
      exp.free(inPtr);
      exp.free(outPtr);
    },
  };
}

/**
 * Streams render quanta (any size, 128 in browsers) through RNNoise frames of 480 samples. Latency is a fixed 480
 * samples (10 ms): the output ring starts with 480 zeros, which also guarantees it never underruns for any quantum size.
 * Without an engine, or when disabled, it is a passthrough that only replaces NaN/Infinity with 0.
 */
export class RnnoiseProcessorCore {
  private engine: RnnoiseEngine | null = null;
  private enabled = true;
  private failure: Error | null = null;
  private readonly inRing = new FloatRing(RNNOISE_FRAME_SIZE);
  private readonly outRing = new FloatRing(RNNOISE_FRAME_SIZE * 2 + 1);
  private readonly frame = new Float32Array(RNNOISE_FRAME_SIZE);

  /** Install (or remove) the engine; resets the rings. The core takes ownership of `engine`. */
  setEngine(engine: RnnoiseEngine | null): void {
    this.engine?.destroy();
    this.engine = engine;
    this.failure = null;
    this.resetRings();
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.resetRings();
  }

  get active(): boolean {
    return this.engine !== null && this.enabled;
  }

  /** Set when the engine threw inside `process`; the core stays in passthrough until a new engine is installed. */
  get error(): Error | null {
    return this.failure;
  }

  private resetRings(): void {
    this.inRing.clear();
    this.outRing.clear();
    if (this.engine !== null && this.enabled) {
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) this.outRing.push(0);
    }
  }

  /** `input` may be missing (nothing connected): it counts as silence. Fills all of `output`. */
  process(input: Float32Array | undefined, output: Float32Array): void {
    const n = output.length;
    const engine = this.engine;
    if (engine === null || !this.enabled) {
      for (let i = 0; i < n; i++) output[i] = input === undefined ? 0 : sanitizeSample(input[i] ?? 0);
      return;
    }
    const frame = this.frame;
    for (let i = 0; i < n; i++) {
      let s = input === undefined ? 0 : sanitizeSample(input[i] ?? 0);
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      this.inRing.push(s * PCM_SCALE);
      if (this.inRing.length === RNNOISE_FRAME_SIZE) {
        for (let j = 0; j < RNNOISE_FRAME_SIZE; j++) frame[j] = this.inRing.shift();
        try {
          engine.process(frame);
        } catch (e) {
          this.failure = e instanceof Error ? e : new Error('rnnoise: process failed');
          this.engine = null;
          engine.destroy();
          this.resetRings();
          // finish this quantum as a passthrough of the samples not yet written
          for (let k = i; k < n; k++) output[k] = input === undefined ? 0 : sanitizeSample(input[k] ?? 0);
          return;
        }
        for (let j = 0; j < RNNOISE_FRAME_SIZE; j++) {
          let o = sanitizeSample(frame[j] ?? 0) * INV_PCM_SCALE;
          if (o > 1) o = 1;
          else if (o < -1) o = -1;
          this.outRing.push(o);
        }
      }
      output[i] = this.outRing.shift();
    }
  }

  /** Release the engine. Idempotent. */
  destroy(): void {
    this.engine?.destroy();
    this.engine = null;
    this.resetRings();
  }
}

export interface WorkletPortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((this: MessagePort, event: MessageEvent) => unknown) | null;
}

/** Message handling and render loop of the processor, separated from the `AudioWorkletProcessor` global. */
export class RnnoiseWorkletController {
  private alive = true;
  private reported = false;

  constructor(
    private readonly port: WorkletPortLike,
    private readonly instantiate: (bytes: ArrayBuffer) => RnnoiseEngine = instantiateRnnoise,
    private readonly core: RnnoiseProcessorCore = new RnnoiseProcessorCore(),
  ) {}

  get isAlive(): boolean {
    return this.alive;
  }

  /** Start listening and ask the main thread for the module bytes. */
  start(): void {
    this.port.onmessage = (e: MessageEvent): void => {
      this.onMessage(e.data);
    };
    this.post({ type: 'request-wasm' });
  }

  private post(m: WorkletToMain): void {
    this.port.postMessage(m);
  }

  private onMessage(data: unknown): void {
    if (!this.alive) return;
    const m = parseMainMessage(data);
    if (m === null) return;
    switch (m.type) {
      case 'wasm':
        try {
          this.core.setEngine(this.instantiate(m.bytes));
          this.post({ type: 'ready' });
        } catch (e) {
          this.core.setEngine(null);
          this.post({ type: 'error', reason: e instanceof Error ? e.message : 'instantiate failed' });
        }
        break;
      case 'enable':
        this.core.setEnabled(m.enabled);
        break;
      case 'destroy':
        this.destroy();
        break;
    }
  }

  /** Idempotent; afterwards `process` returns false so that the browser can collect the processor. */
  destroy(): void {
    if (!this.alive) return;
    this.alive = false;
    this.core.destroy();
    this.port.onmessage = null;
    this.post({ type: 'destroyed' });
  }

  /** Render quantum. Returns whether the processor must stay alive. */
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (!this.alive) return false;
    const out = outputs[0];
    const first = out?.[0];
    if (out === undefined || first === undefined) return true;
    this.core.process(inputs[0]?.[0], first);
    for (let c = 1; c < out.length; c++) out[c]?.set(first);
    if (this.core.error !== null && !this.reported) {
      this.reported = true;
      this.post({ type: 'error', reason: this.core.error.message });
    }
    return true;
  }
}

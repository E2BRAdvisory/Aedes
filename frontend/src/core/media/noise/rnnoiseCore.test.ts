import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { RNNOISE_FRAME_SIZE } from './protocol';
import { FloatRing, instantiateRnnoise, RnnoiseProcessorCore, RnnoiseWorkletController, sanitizeSample, type RnnoiseEngine, type WorkletPortLike } from './rnnoiseCore';

/** vitest runs with the frontend directory as cwd (`yarn --cwd`). */
const WASM_PATH = path.resolve(process.cwd(), 'public/rnnoise.wasm');

/** Engine that records frames and halves them (identity would hide a scale bug). */
function halvingEngine() {
  const frames: Float32Array[] = [];
  const engine: RnnoiseEngine & { destroyed: number } = {
    frameSize: RNNOISE_FRAME_SIZE,
    destroyed: 0,
    process(frame) {
      frames.push(frame.slice());
      for (let i = 0; i < frame.length; i++) frame[i] = (frame[i] ?? 0) / 2;
      return 0.5;
    },
    destroy() {
      this.destroyed++;
    },
  };
  return { engine, frames };
}

function ramp(n: number, from = 0): Float32Array {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = ((from + i) % 1000) / 2000; // 0..0.4995
  return a;
}

describe('sanitizeSample', () => {
  it('keeps finite values and zeroes NaN and the infinities', () => {
    expect(sanitizeSample(0.25)).toBe(0.25);
    expect(sanitizeSample(-1.5)).toBe(-1.5);
    expect(sanitizeSample(Number.NaN)).toBe(0);
    expect(sanitizeSample(Infinity)).toBe(0);
    expect(sanitizeSample(-Infinity)).toBe(0);
  });
});

describe('FloatRing', () => {
  it('is a FIFO that wraps around and refuses to overflow', () => {
    const r = new FloatRing(3);
    expect([r.push(1), r.push(2), r.push(3), r.push(4)]).toEqual([true, true, true, false]);
    expect(r.shift()).toBe(1);
    expect(r.push(5)).toBe(true); // wraps
    expect([r.shift(), r.shift(), r.shift(), r.shift()]).toEqual([2, 3, 5, 0]); // empty -> 0
    expect(r.length).toBe(0);
    r.push(9);
    r.clear();
    expect(r.length).toBe(0);
  });
});

describe('RnnoiseProcessorCore', () => {
  it('is a NaN/Infinity-sanitising passthrough without an engine', () => {
    const core = new RnnoiseProcessorCore();
    const out = new Float32Array(5);
    core.process(Float32Array.of(0.5, Number.NaN, Infinity, -Infinity, -0.25), out);
    expect(Array.from(out)).toEqual([0.5, 0, 0, 0, -0.25]);
    core.process(undefined, out);
    expect(Array.from(out)).toEqual([0, 0, 0, 0, 0]);
    expect(core.active).toBe(false);
  });

  it('is a passthrough when disabled, even with an engine, and does not feed the engine', () => {
    const { engine, frames } = halvingEngine();
    const core = new RnnoiseProcessorCore();
    core.setEngine(engine);
    core.setEnabled(false);
    const out = new Float32Array(RNNOISE_FRAME_SIZE * 2);
    core.process(ramp(out.length), out);
    expect(frames).toHaveLength(0);
    expect(out[10]).toBeCloseTo(ramp(11)[10] ?? 0, 6);
    const nan = new Float32Array(4);
    core.process(Float32Array.of(Number.NaN, 1, Number.NaN, 2), nan);
    expect(Array.from(nan)).toEqual([0, 1, 0, 2]);
  });

  it('feeds the engine 480-sample frames in the 16-bit PCM scale and delays the output by exactly one frame', () => {
    const { engine, frames } = halvingEngine();
    const core = new RnnoiseProcessorCore();
    core.setEngine(engine);
    const input = ramp(RNNOISE_FRAME_SIZE * 3);
    const output = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 128) core.process(input.subarray(i, Math.min(i + 128, input.length)), output.subarray(i, Math.min(i + 128, input.length)));
    expect(frames).toHaveLength(3); // 1440 samples = 3 frames, the third completes at the very last sample
    expect(frames[0]?.length).toBe(RNNOISE_FRAME_SIZE);
    expect(frames[0]?.[10]).toBeCloseTo((input[10] ?? 0) * 32768, 3);
    for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) expect(output[i]).toBe(0); // priming silence
    for (let i = RNNOISE_FRAME_SIZE; i < input.length; i++) expect(output[i]).toBeCloseTo((input[i - RNNOISE_FRAME_SIZE] ?? 0) / 2, 5);
  });

  it.each([1, 7, 100, 128, 480, 481, 1000, 1441])('keeps order and never underruns with a quantum of %i samples', (q) => {
    const { engine, frames } = halvingEngine();
    const core = new RnnoiseProcessorCore();
    core.setEngine(engine);
    const total = RNNOISE_FRAME_SIZE * 7 + 13;
    const input = ramp(total);
    const output = new Float32Array(total);
    for (let i = 0; i < total; i += q) {
      const end = Math.min(i + q, total);
      core.process(input.subarray(i, end), output.subarray(i, end));
    }
    expect(frames).toHaveLength(Math.floor(total / RNNOISE_FRAME_SIZE));
    for (let i = RNNOISE_FRAME_SIZE; i < total; i++) {
      // every sample after the priming delay is the (halved) input of 480 samples ago, never a hole
      expect(output[i], `sample ${String(i)}`).toBeCloseTo((input[i - RNNOISE_FRAME_SIZE] ?? 0) / 2, 5);
    }
  });

  it('cleans NaN/Infinity/overload on the way in and out of the engine', () => {
    const { engine, frames } = halvingEngine();
    const core = new RnnoiseProcessorCore();
    core.setEngine(engine);
    const input = new Float32Array(RNNOISE_FRAME_SIZE).fill(0.1);
    input[0] = Number.NaN;
    input[1] = Infinity;
    input[2] = 40; // clipped to full scale
    const out = new Float32Array(RNNOISE_FRAME_SIZE);
    core.process(input, out);
    expect(frames[0]?.[0]).toBe(0);
    expect(frames[0]?.[1]).toBe(0);
    expect(frames[0]?.[2]).toBe(32768);
    expect(Array.from(out).every((v) => Number.isFinite(v))).toBe(true);
  });

  it('sanitises a NaN produced by the engine', () => {
    const core = new RnnoiseProcessorCore();
    core.setEngine({ frameSize: RNNOISE_FRAME_SIZE, process: (f) => (f.fill(Number.NaN), 0), destroy: () => undefined });
    const out = new Float32Array(RNNOISE_FRAME_SIZE * 2);
    core.process(new Float32Array(out.length).fill(0.2), out);
    expect(Array.from(out).every((v) => v === 0)).toBe(true);
  });

  it('goes back to passthrough and reports the error when the engine throws', () => {
    const core = new RnnoiseProcessorCore();
    const destroySpy = vi.fn();
    const engine: RnnoiseEngine = {
      frameSize: RNNOISE_FRAME_SIZE,
      process: () => {
        throw new Error('boom');
      },
      destroy: destroySpy,
    };
    core.setEngine(engine);
    const out = new Float32Array(RNNOISE_FRAME_SIZE + 10);
    core.process(new Float32Array(out.length).fill(0.3), out);
    expect(core.error?.message).toBe('boom');
    expect(core.active).toBe(false);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(out[RNNOISE_FRAME_SIZE + 5]).toBeCloseTo(0.3, 6);
  });

  it('re-primes when enabled again and destroys the engine once', () => {
    const { engine } = halvingEngine();
    const core = new RnnoiseProcessorCore();
    core.setEngine(engine);
    const out = new Float32Array(RNNOISE_FRAME_SIZE);
    core.process(ramp(out.length), out);
    core.setEnabled(false);
    core.setEnabled(true);
    core.process(ramp(out.length, 5), out);
    expect(out[0]).toBe(0); // stale audio from before the pause is not replayed
    core.destroy();
    core.destroy();
    expect(engine.destroyed).toBe(1);
    core.process(Float32Array.of(0.4), new Float32Array(1)); // passthrough after destroy, no throw
  });
});

describe('instantiateRnnoise (memory growth)', () => {
  it('rebuilds the views over the new buffer when the memory buffer is replaced', () => {
    const buffers = [new ArrayBuffer(4096), new ArrayBuffer(4096)];
    let current = buffers[0] as ArrayBuffer;
    const seen: ArrayBuffer[] = [];
    const memory = Object.create(WebAssembly.Memory.prototype, { buffer: { get: () => current } }) as WebAssembly.Memory;
    const exportsFake = {
      memory,
      malloc: vi.fn().mockReturnValueOnce(64).mockReturnValueOnce(2048),
      free: vi.fn(),
      rnnoise_get_frame_size: () => RNNOISE_FRAME_SIZE,
      rnnoise_create: () => 8,
      rnnoise_destroy: vi.fn(),
      rnnoise_process_frame: (_state: number, out: number, input: number) => {
        const f = new Float32Array(current, input, RNNOISE_FRAME_SIZE);
        seen.push(current);
        new Float32Array(current, out, RNNOISE_FRAME_SIZE).set(f.map((v) => v + 1)); // writes only through the CURRENT buffer
        return 0.5;
      },
    };
    const FakeInstance = function (this: { exports: unknown }) {
      this.exports = exportsFake;
    };
    const FakeModule = function () {
      return undefined;
    };
    vi.stubGlobal('WebAssembly', { Module: FakeModule, Instance: FakeInstance, Memory: WebAssembly.Memory });
    try {
      const engine = instantiateRnnoise(new Uint8Array(8));
      const frame = new Float32Array(RNNOISE_FRAME_SIZE).fill(1);
      engine.process(frame);
      expect(frame[0]).toBe(2);
      current = buffers[1] as ArrayBuffer; // memory.grow detached the old buffer
      const frame2 = new Float32Array(RNNOISE_FRAME_SIZE).fill(3);
      engine.process(frame2);
      expect(seen[1]).toBe(buffers[1]);
      expect(frame2[0]).toBe(4); // would still be 3 (stale views over the old buffer) without the rebuild
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('instantiateRnnoise (real module)', () => {
  const bytes = readFileSync(WASM_PATH);

  it('compiles synchronously and denoises 480-sample frames in the +-32768 scale', () => {
    const engine = instantiateRnnoise(bytes);
    expect(engine.frameSize).toBe(480);
    // loud stationary white noise: after a few frames RNNoise must attenuate it clearly
    let seed = 1;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff - 0.5;
    };
    const frame = new Float32Array(480);
    let inRms = 0;
    let outRms = 0;
    for (let n = 0; n < 60; n++) {
      for (let i = 0; i < 480; i++) frame[i] = rnd() * 8000;
      if (n === 59) inRms = Math.sqrt(frame.reduce((s, v) => s + v * v, 0) / 480);
      const vad = engine.process(frame);
      expect(vad).toBeGreaterThanOrEqual(0);
      expect(vad).toBeLessThanOrEqual(1);
    }
    outRms = Math.sqrt(frame.reduce((s, v) => s + v * v, 0) / 480);
    expect(Number.isFinite(outRms)).toBe(true);
    expect(outRms).toBeLessThan(inRms * 0.5);
    engine.destroy();
    engine.destroy(); // idempotent
    expect(engine.process(frame)).toBe(0);
  });

  it('works through the core with a 128-sample quantum', () => {
    const core = new RnnoiseProcessorCore();
    core.setEngine(instantiateRnnoise(bytes));
    const out = new Float32Array(128);
    for (let n = 0; n < 200; n++) {
      core.process(new Float32Array(128).fill(0.05), out);
      expect(out.every((v) => Number.isFinite(v) && Math.abs(v) <= 1)).toBe(true);
    }
    core.destroy();
  });

  it('rejects malformed bytes and modules without the RNNoise exports', () => {
    expect(() => instantiateRnnoise(new Uint8Array([1, 2, 3, 4]))).toThrow();
    const empty = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // valid module with nothing in it
    expect(() => instantiateRnnoise(empty)).toThrow(/memory/);
  });
});

function fakePort() {
  const sent: unknown[] = [];
  const port: WorkletPortLike & { sent: unknown[]; emit(data: unknown): void } = {
    sent,
    onmessage: null,
    postMessage: (m) => {
      sent.push(m);
    },
    emit(data) {
      port.onmessage?.call(undefined as unknown as MessagePort, { data } as MessageEvent);
    },
  };
  return port;
}

describe('RnnoiseWorkletController', () => {
  it('asks for the wasm, instantiates it synchronously on `wasm`, answers ready', () => {
    const port = fakePort();
    const { engine } = halvingEngine();
    const instantiate = vi.fn<(bytes: ArrayBuffer) => RnnoiseEngine>(() => engine);
    const c = new RnnoiseWorkletController(port, instantiate);
    c.start();
    expect(port.sent).toEqual([{ type: 'request-wasm' }]);
    const bytes = new ArrayBuffer(8);
    port.emit({ type: 'wasm', bytes });
    expect(instantiate).toHaveBeenCalledWith(bytes);
    expect(port.sent.at(-1)).toEqual({ type: 'ready' });
  });

  it('reports an instantiation failure as `error` and stays a passthrough', () => {
    const port = fakePort();
    const c = new RnnoiseWorkletController(port, () => {
      throw new Error('bad module');
    });
    c.start();
    port.emit({ type: 'wasm', bytes: new ArrayBuffer(8) });
    expect(port.sent.at(-1)).toEqual({ type: 'error', reason: 'bad module' });
    const out = new Float32Array(3);
    expect(c.process([[Float32Array.of(1, Number.NaN, 2)]], [[out]])).toBe(true);
    expect(Array.from(out)).toEqual([1, 0, 2]);
  });

  it('ignores malformed messages', () => {
    const port = fakePort();
    const instantiate = vi.fn();
    const c = new RnnoiseWorkletController(port, instantiate);
    c.start();
    for (const m of [null, 'wasm', 7, {}, { type: 'wasm' }, { type: 'wasm', bytes: 'x' }, { type: 'enable', enabled: 'yes' }, { type: 'nope' }]) port.emit(m);
    expect(instantiate).not.toHaveBeenCalled();
    expect(port.sent).toHaveLength(1);
  });

  it('`enable` switches between suppression and passthrough', () => {
    const port = fakePort();
    const { engine, frames } = halvingEngine();
    const c = new RnnoiseWorkletController(port, () => engine);
    c.start();
    port.emit({ type: 'wasm', bytes: new ArrayBuffer(8) });
    port.emit({ type: 'enable', enabled: false });
    const out = new Float32Array(RNNOISE_FRAME_SIZE);
    c.process([[new Float32Array(RNNOISE_FRAME_SIZE).fill(0.5)]], [[out]]);
    expect(frames).toHaveLength(0);
    expect(out[0]).toBe(0.5);
    port.emit({ type: 'enable', enabled: true });
    c.process([[new Float32Array(RNNOISE_FRAME_SIZE).fill(0.5)]], [[out]]);
    expect(frames).toHaveLength(1);
  });

  it('`destroy` releases the engine once, acknowledges once, stops processing and ignores later messages', () => {
    const port = fakePort();
    const { engine } = halvingEngine();
    const instantiate = vi.fn(() => engine);
    const c = new RnnoiseWorkletController(port, instantiate);
    c.start();
    port.emit({ type: 'wasm', bytes: new ArrayBuffer(8) });
    port.emit({ type: 'destroy' });
    c.destroy(); // idempotent
    expect(engine.destroyed).toBe(1);
    expect(port.sent.filter((m) => (m as { type: string }).type === 'destroyed')).toHaveLength(1);
    expect(port.onmessage).toBeNull();
    expect(c.isAlive).toBe(false);
    expect(c.process([[new Float32Array(128)]], [[new Float32Array(128)]])).toBe(false);
  });

  it('copies the first channel to every output channel, treats a missing input as silence, survives empty outputs', () => {
    const port = fakePort();
    const c = new RnnoiseWorkletController(port);
    c.start();
    const left = new Float32Array(4);
    const right = new Float32Array(4).fill(9);
    c.process([[Float32Array.of(1, 2, 3, 4)]], [[left, right]]);
    expect(Array.from(right)).toEqual([1, 2, 3, 4]);
    c.process([[]], [[left, right]]);
    expect(Array.from(left)).toEqual([0, 0, 0, 0]);
    expect(Array.from(right)).toEqual([0, 0, 0, 0]);
    expect(c.process([], [])).toBe(true);
  });

  it('reports a runtime engine failure once', () => {
    const port = fakePort();
    const c = new RnnoiseWorkletController(port, () => ({
      frameSize: RNNOISE_FRAME_SIZE,
      process: () => {
        throw new Error('oops');
      },
      destroy: () => undefined,
    }));
    c.start();
    port.emit({ type: 'wasm', bytes: new ArrayBuffer(8) });
    const out = new Float32Array(RNNOISE_FRAME_SIZE);
    c.process([[new Float32Array(RNNOISE_FRAME_SIZE)]], [[out]]);
    c.process([[new Float32Array(RNNOISE_FRAME_SIZE)]], [[out]]);
    expect(port.sent.filter((m) => (m as { type: string }).type === 'error')).toEqual([{ type: 'error', reason: 'oops' }]);
  });
});

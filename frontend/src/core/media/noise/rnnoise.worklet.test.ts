import { afterEach, describe, expect, it, vi } from 'vitest';

import { RNNOISE_PROCESSOR_NAME } from './protocol';

describe('rnnoise.worklet entry', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('registers the processor, which asks for the wasm as soon as it is constructed and delegates `process`', async () => {
    const sent: unknown[] = [];
    class FakeProcessor {
      port = { postMessage: (m: unknown) => sent.push(m), onmessage: null as unknown };
    }
    const registered = new Map<string, new () => { process(i: Float32Array[][], o: Float32Array[][]): boolean }>();
    vi.stubGlobal('AudioWorkletProcessor', FakeProcessor);
    vi.stubGlobal('registerProcessor', (name: string, ctor: new () => { process(i: Float32Array[][], o: Float32Array[][]): boolean }) => registered.set(name, ctor));
    await import('./rnnoise.worklet');
    const Ctor = registered.get(RNNOISE_PROCESSOR_NAME);
    expect(Ctor).toBeDefined();
    const p = new (Ctor as NonNullable<typeof Ctor>)();
    expect(sent).toEqual([{ type: 'request-wasm' }]);
    const out = new Float32Array(3);
    expect(p.process([[Float32Array.of(1, Number.NaN, 3)]], [[out]])).toBe(true);
    expect(Array.from(out)).toEqual([1, 0, 3]);
  });
});

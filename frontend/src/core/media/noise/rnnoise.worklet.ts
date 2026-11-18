/**
 * AudioWorklet entry (bundled by `build.mjs` as a classic-script iife under `assets/workers/`). All the logic lives in
 * `rnnoiseCore.ts`; this file only binds it to the worklet globals.
 */
import { RNNOISE_PROCESSOR_NAME } from './protocol';
import { RnnoiseWorkletController } from './rnnoiseCore';

// AudioWorkletGlobalScope globals (the project compiles with lib "DOM", which does not describe them).
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

class RnnoiseProcessor extends AudioWorkletProcessor {
  private readonly controller: RnnoiseWorkletController;

  constructor() {
    super();
    this.controller = new RnnoiseWorkletController(this.port);
    this.controller.start();
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    return this.controller.process(inputs, outputs);
  }
}

registerProcessor(RNNOISE_PROCESSOR_NAME, RnnoiseProcessor);

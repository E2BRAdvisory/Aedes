/**
 * Contract between the main thread (`NoiseSuppressor`) and the RNNoise AudioWorklet (`rnnoise.worklet.ts`).
 * Plain data, no browser API: both bundles import it.
 *
 * Handshake (the worklet scope has no `fetch`, so the main thread downloads the bytes):
 *   worklet -> main  `request-wasm`            sent once, when the processor has been constructed
 *   main -> worklet  `wasm {bytes}`            the module bytes (transferred); the worklet compiles them SYNCHRONOUSLY
 *   worklet -> main  `ready` | `error {reason}`
 *   main -> worklet  `enable {enabled}`        false = NaN-sanitising passthrough
 *   main -> worklet  `destroy`                 release the WASM state; the processor then returns `false` from `process`
 *   worklet -> main  `destroyed`               acknowledgement (informational)
 * Nothing is posted per audio frame.
 */

export const RNNOISE_PROCESSOR_NAME = 'aedes-rnnoise';
/** Logical name of the worklet entry in `asset-manifest.json` (the build hashes the file name). */
export const RNNOISE_WORKLET_ENTRY = 'core/media/noise/rnnoise.worklet';
/** Public path of the WASM module (same origin, copied verbatim from `public/`). */
export const RNNOISE_WASM_URL = '/rnnoise.wasm';
/** RNNoise only works at 48 kHz. */
export const RNNOISE_SAMPLE_RATE = 48000;
/** Samples per RNNoise frame (10 ms at 48 kHz). */
export const RNNOISE_FRAME_SIZE = 480;
/** Upper bound accepted for the downloaded module before it is handed to the worklet (the real one is 3.6 MB). */
export const RNNOISE_WASM_MAX_BYTES = 8 * 1024 * 1024;
/** Init budget: worklet module load + WASM download + compile. */
export const RNNOISE_INIT_TIMEOUT_MS = 10_000;

export type MainToWorklet =
  | { type: 'wasm'; bytes: ArrayBuffer }
  | { type: 'enable'; enabled: boolean }
  | { type: 'destroy' };

export type WorkletToMain =
  | { type: 'request-wasm' }
  | { type: 'ready' }
  | { type: 'error'; reason: string }
  | { type: 'destroyed' };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Validates a message received by the worklet (untrusted shape, same origin). */
export function parseMainMessage(data: unknown): MainToWorklet | null {
  if (!isRecord(data)) return null;
  switch (data['type']) {
    case 'wasm': {
      const bytes = data['bytes'];
      return bytes instanceof ArrayBuffer ? { type: 'wasm', bytes } : null;
    }
    case 'enable':
      return typeof data['enabled'] === 'boolean' ? { type: 'enable', enabled: data['enabled'] } : null;
    case 'destroy':
      return { type: 'destroy' };
    default:
      return null;
  }
}

/** Validates a message received by the main thread. */
export function parseWorkletMessage(data: unknown): WorkletToMain | null {
  if (!isRecord(data)) return null;
  switch (data['type']) {
    case 'request-wasm':
    case 'ready':
    case 'destroyed':
      return { type: data['type'] };
    case 'error':
      return { type: 'error', reason: typeof data['reason'] === 'string' ? data['reason'].slice(0, 200) : 'unknown' };
    default:
      return null;
  }
}

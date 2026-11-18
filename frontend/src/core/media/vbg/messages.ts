/**
 * Messages between the main thread and the virtual-background worker, with the validators that run on BOTH sides before
 * a message is used. The worker only ever receives configuration and the frame streams (never user data, never a URL it
 * has not been told to load by the pipeline), and the main thread only acts on the closed set of replies below.
 */

export type VbgEffectMode = 'blur' | 'image';

/** Why a run ended. The UI maps every code to the same "effect off" notice; the code is for logs and tests. */
export type VbgErrorCode = 'model' | 'gpu' | 'frame' | 'internal';

export const VBG_ERROR_CODES: readonly VbgErrorCode[] = ['model', 'gpu', 'frame', 'internal'];

/** Static limits shared by pipeline and worker. */
export const VBG_LIMITS = {
  fps: 15,
  maxHeight: 720,
  maxHeightIos: 480,
  blurPx: 12,
  /** Frames the processor may buffer before dropping the oldest (never an unbounded queue). */
  maxBuffer: 2,
} as const;

export interface VbgInitMessage {
  type: 'init';
  modelUrl: string;
  wasmBase: string;
  mode: VbgEffectMode;
  fps: number;
  maxHeight: number;
  blurPx: number;
  /** `ImageBitmap` for mode `image`, else `null`. Posted WITHOUT a transfer list: the worker gets a clone, the pipeline keeps its own. */
  image: unknown;
  /** `ReadableStream<VideoFrame>` / `WritableStream<VideoFrame>`: these two ARE transferred. */
  readable: unknown;
  writable: unknown;
}
export interface VbgConfigMessage {
  type: 'config';
  mode: VbgEffectMode;
  image: unknown;
}
export interface VbgStopMessage {
  type: 'stop';
}
export type VbgCommand = VbgInitMessage | VbgConfigMessage | VbgStopMessage;

export type VbgWorkerEvent =
  | { type: 'ready' }
  | { type: 'error'; code: VbgErrorCode }
  | { type: 'stats'; processed: number; dropped: number };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const isMode = (v: unknown): v is VbgEffectMode => v === 'blur' || v === 'image';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e9;
const isLimited = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Same-origin, path-only URLs: the worker never fetches anything the pipeline did not build from `/vbg/`. */
export function isSafeAssetUrl(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 256 && /^\/[A-Za-z0-9._\-/]*$/.test(v) && !v.startsWith('//') && !v.includes('..');
}

/** Validate a message received by the worker. Returns `null` for anything that is not exactly a known command. */
export function parseCommand(data: unknown): VbgCommand | null {
  if (!isRecord(data)) return null;
  switch (data['type']) {
    case 'stop':
      return { type: 'stop' };
    case 'config': {
      const { mode, image } = data;
      if (!isMode(mode)) return null;
      if (mode === 'image' && image === null) return null;
      return { type: 'config', mode, image: image ?? null };
    }
    case 'init': {
      const { modelUrl, wasmBase, mode, fps, maxHeight, blurPx, image, readable, writable } = data;
      if (!isSafeAssetUrl(modelUrl) || !isSafeAssetUrl(wasmBase) || !isMode(mode)) return null;
      if (!isLimited(fps, 1, 30) || !isLimited(maxHeight, 120, 1080) || !isLimited(blurPx, 0, 64)) return null;
      if (readable === undefined || writable === undefined || readable === null || writable === null) return null;
      if (mode === 'image' && (image === undefined || image === null)) return null;
      return { type: 'init', modelUrl, wasmBase, mode, fps, maxHeight, blurPx, image: image ?? null, readable, writable };
    }
    default:
      return null;
  }
}

/** Validate a message received from the worker. Returns `null` for anything unknown or malformed. */
export function parseEvent(data: unknown): VbgWorkerEvent | null {
  if (!isRecord(data)) return null;
  switch (data['type']) {
    case 'ready':
      return { type: 'ready' };
    case 'error': {
      const code = data['code'];
      return VBG_ERROR_CODES.includes(code as VbgErrorCode) ? { type: 'error', code: code as VbgErrorCode } : null;
    }
    case 'stats': {
      const { processed, dropped } = data;
      return isCount(processed) && isCount(dropped) ? { type: 'stats', processed, dropped } : null;
    }
    default:
      return null;
  }
}

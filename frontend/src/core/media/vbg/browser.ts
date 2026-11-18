/**
 * Real-browser dependencies of the pipeline: worker creation (hashed URL from `/asset-manifest.json`), insertable
 * streams, the Safari fallback. Everything is created lazily and reached through globals only here, so the rest of the
 * module is testable with fakes.
 */
import { isSafeAssetUrl } from './messages';
import { SafariFallback } from './safariFallback';
import type { FallbackLike, InsertableStreams, PipelineTimers, VbgPipelineDeps, WorkerLike } from './VbgPipeline';

/** Logical name of the worker in `asset-manifest.json` (see `build.mjs`). */
export const VBG_WORKER_KEY = 'core/media/vbg/vbg.worker';

interface ProcessorCtor {
  new (init: { track: MediaStreamTrack; maxBufferSize?: number }): { readable: unknown };
}
interface GeneratorCtor {
  new (init: { kind: 'video' }): MediaStreamTrack & { writable: unknown };
}

/** Resolve the worker script URL: the manifest entry, validated as a same-origin path. Rejects on any problem. */
export async function resolveWorkerUrl(fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<string> {
  const res = await fetchFn('/asset-manifest.json', { credentials: 'same-origin', cache: 'no-cache' });
  if (!res.ok) throw new Error('manifest unavailable');
  const body: unknown = await res.json();
  const entries = typeof body === 'object' && body !== null ? (body as { entries?: unknown }).entries : undefined;
  const entry = typeof entries === 'object' && entries !== null ? (entries as Record<string, unknown>)[VBG_WORKER_KEY] : undefined;
  const js = typeof entry === 'object' && entry !== null ? (entry as { js?: unknown }).js : undefined;
  if (!isSafeAssetUrl(js) || !js.endsWith('.js')) throw new Error('worker entry missing');
  return js;
}

export function supportsInsertableStreams(g: typeof globalThis = globalThis): boolean {
  const o = g as unknown as Record<string, unknown>;
  return (
    typeof o['MediaStreamTrackProcessor'] === 'function' &&
    typeof o['MediaStreamTrackGenerator'] === 'function' &&
    typeof o['Worker'] === 'function' &&
    typeof o['OffscreenCanvas'] === 'function' &&
    typeof o['VideoFrame'] === 'function'
  );
}

export interface BrowserDepsOptions {
  resolveWorkerUrl?: () => Promise<string>;
  timers?: PipelineTimers;
}

export function createBrowserVbgDeps(options: BrowserDepsOptions = {}): VbgPipelineDeps {
  const resolve = options.resolveWorkerUrl ?? (() => resolveWorkerUrl());
  const timers: PipelineTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => { globalThis.clearTimeout(h as number); },
  };
  return {
    timers,
    now: () => performance.now(),
    closeBitmap: (b) => { if (typeof ImageBitmap !== 'undefined' && b instanceof ImageBitmap) b.close(); },
    async createWorker(): Promise<WorkerLike> {
      return new Worker(await resolve(), { name: 'aedes-vbg' }) as unknown as WorkerLike;
    },
    createStreams(raw, maxBuffer): InsertableStreams | null {
      if (!supportsInsertableStreams()) return null;
      const g = globalThis as unknown as { MediaStreamTrackProcessor: ProcessorCtor; MediaStreamTrackGenerator: GeneratorCtor };
      const processor = new g.MediaStreamTrackProcessor({ track: raw, maxBufferSize: maxBuffer });
      const generator = new g.MediaStreamTrackGenerator({ kind: 'video' });
      return { readable: processor.readable, writable: generator.writable, output: generator };
    },
    createFallback(opts): FallbackLike | null {
      if (typeof document === 'undefined') return null;
      return new SafariFallback(
        {
          timers,
          now: () => performance.now(),
          onVisible: (listener) => {
            const handler = (): void => { if (document.visibilityState === 'visible') listener(); };
            document.addEventListener('visibilitychange', handler);
            return () => { document.removeEventListener('visibilitychange', handler); };
          },
          createCanvas: (w, h) => {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            return c;
          },
          captureTrack: (canvas, fps) => (canvas as unknown as HTMLCanvasElement).captureStream(fps).getVideoTracks()[0] ?? null,
          createVideo: (track) => {
            const v = document.createElement('video');
            v.muted = true;
            v.playsInline = true;
            v.srcObject = new MediaStream([track]);
            return {
              get videoWidth() { return v.videoWidth; },
              get videoHeight() { return v.videoHeight; },
              get readyState() { return v.readyState; },
              play: () => v.play(),
              dispose: () => {
                v.pause();
                v.srcObject = null;
              },
            };
          },
          createSegmenter: async (o) => (await import('./segmenter')).createMediaPipeSegmenter(o),
        },
        { modelUrl: '/vbg/selfie_segmenter.tflite', wasmBase: '/vbg/wasm', fps: opts.fps, maxHeight: opts.maxHeight, blurPx: opts.blurPx, onError: (code) => { opts.onError(code); } },
      );
    },
  };
}

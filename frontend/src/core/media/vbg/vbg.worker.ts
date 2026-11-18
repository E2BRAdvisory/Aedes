/**
 * Virtual-background worker entry (built as a classic-script iife by `build.mjs`: `*.worker.ts`). All logic lives in
 * `workerCore.ts`; this file only binds the worker globals. Messages are validated by `parseCommand` before use.
 */
import type { VbgWorkerEvent } from './messages';
import { createMediaPipeSegmenter } from './segmenter';
import { VbgWorkerCore } from './workerCore';

interface WorkerScope {
  postMessage(message: VbgWorkerEvent): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
}

declare const self: WorkerScope;

const core = new VbgWorkerCore({
  post: (event) => { self.postMessage(event); },
  createSegmenter: createMediaPipeSegmenter,
  createCanvas: (w, h) => new OffscreenCanvas(w, h),
  createImageData: (w, h) => new ImageData(w, h),
  makeFrame: (canvas, timestamp) => new VideoFrame(canvas as OffscreenCanvas, { timestamp }),
  getReader: (r) => (r instanceof ReadableStream ? r.getReader() : null),
  getWriter: (w) => (w instanceof WritableStream ? w.getWriter() : null),
  asBitmap: (v) => (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap ? v : null),
  now: () => performance.now(),
});

self.onmessage = (event) => {
  core.handle(event.data);
};

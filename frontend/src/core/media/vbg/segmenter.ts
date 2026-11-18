/**
 * Thin wrapper over the MediaPipe `ImageSegmenter` (selfie_segmenter). Everything is loaded from our own origin
 * (`/vbg/`: wasm runtime and model; the CSP has no other origin). The module is used by the worker (static import) and, only
 * when the Safari fallback runs, by the main thread (dynamic import of this file keeps MediaPipe out of the app chunk).
 */
import type { MaskData } from './compositor';

export interface Segmenter {
  /** Person probability mask of `image` or `null` when the model produced none. Throws on a runtime failure. */
  segment(image: unknown, timestampMs: number): MaskData | null;
  close(): void;
}

export interface SegmenterOptions {
  modelUrl: string;
  /** Directory that holds `vision_wasm_internal.{js,wasm}` (no trailing slash needed). */
  wasmBase: string;
  delegate: 'GPU' | 'CPU';
}
export type SegmenterFactory = (options: SegmenterOptions) => Promise<Segmenter>;

/** `selfie_segmenter` has a single output: the person confidence. */
const PERSON_MASK_INDEX = 0;

export const createMediaPipeSegmenter: SegmenterFactory = async (options) => {
  const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision');
  const fileset = await FilesetResolver.forVisionTasks(options.wasmBase);
  const segmenter = await ImageSegmenter.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: options.modelUrl, delegate: options.delegate },
    runningMode: 'VIDEO',
    outputConfidenceMasks: true,
    outputCategoryMask: false,
  });
  return {
    segment(image, timestampMs) {
      let result: MaskData | null = null;
      segmenter.segmentForVideo(image as Parameters<typeof segmenter.segmentForVideo>[0], timestampMs, (r) => {
        const mask = r.confidenceMasks?.[PERSON_MASK_INDEX];
        if (mask !== undefined) {
          // copy: the mask is owned by MediaPipe and closed right after the callback
          result = { data: new Float32Array(mask.getAsFloat32Array()), width: mask.width, height: mask.height };
        }
        r.close();
      });
      return result;
    },
    close() {
      segmenter.close();
    },
  };
};

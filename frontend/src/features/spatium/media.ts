/**
 * The only place of the feature that touches a `MediaStream`, and only to hand the stream the stores expose to an
 * `<audio>`/`<video>` element (`srcObject`). It never acquires, clones, mutates or stops a track: the lifecycle of
 * every stream belongs to `core/media` and `core/webrtc`.
 */
import { createContext, useContext, useEffect, type RefObject } from 'react';

/**
 * Registration of elements whose `play()` the browser refused (autoplay policy). The app wires it to
 * `core/media/audioUnlock` (resumes them on the next gesture and on `visibilitychange`) through `app/services.ts`;
 * `register` returns the function that forgets the element. Without a registry a blocked element simply stays paused.
 */
export interface MediaUnlockRegistry {
  register: (element: HTMLMediaElement) => () => void;
}

export const MediaUnlockContext = createContext<MediaUnlockRegistry | null>(null);

/** True for the rejection a browser gives when autoplay is blocked. */
function isAutoplayBlock(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'NotAllowedError';
}

/**
 * Attaches `stream` to the element and starts playback. Cleanup (unmount, stream change): `srcObject = null` and the
 * unlock registration is dropped. A refused `play()` never surfaces as an unhandled rejection: autoplay blocks go to
 * the unlock registry, an `AbortError` (a newer load interrupted it) is expected and ignored.
 */
export function useAttachStream(ref: RefObject<HTMLMediaElement | null>, stream: MediaStream | null | undefined): void {
  const registry = useContext(MediaUnlockContext);
  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    let forget: (() => void) | null = null;
    let disposed = false;
    const started: unknown = element.play();
    if (started instanceof Promise) {
      started.catch((error: unknown) => {
        if (disposed || !isAutoplayBlock(error)) return;
        forget = registry?.register(element) ?? null;
      });
    }
    return () => {
      disposed = true;
      forget?.();
      element.srcObject = null;
    };
  }, [ref, stream, registry]);
}

/**
 * The only file of the prejoin that touches a `MediaStream`, and only to give the stream the store exposes to a `<video>`
 * (`srcObject`). It never acquires, clones, mutates or stops a track: `core/media` owns every stream, and the stream
 * must survive this component because the room reuses it after the join. Same schema as `features/spatium/media.ts`.
 */
import { useEffect, useRef, type ReactNode } from 'react';

export interface PreviewProps {
  /** Live camera stream, or null (camera off, denied, absent): the fallback is shown instead. */
  stream: MediaStream | null;
  /** Accessible name of the video (translated). */
  label: string;
  /** Shown when there is no stream. */
  fallback: ReactNode;
}

export function Preview({ stream, label, fallback }: PreviewProps) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.muted = true; // the preview never plays sound (no echo); React does not reflect the `muted` prop reliably
    element.srcObject = stream;
    const started: unknown = element.play();
    if (started instanceof Promise) {
      // A refused play() (autoplay policy, or an AbortError from a newer load) is expected and not an application error:
      // the muted inline preview simply stays paused until the next gesture.
      started.catch(() => undefined);
    }
    return () => {
      element.srcObject = null;
    };
  }, [stream]);
  return (
    <div className="pj-preview">
      {stream === null ? (
        <div className="pj-preview__fallback">{fallback}</div>
      ) : (
        <video ref={ref} className="pj-preview__video" playsInline muted autoPlay aria-label={label} />
      )}
    </div>
  );
}

/** Container and codec choice of a recording, and the name of the file (01 section 5.10). */

/** In order of preference: VP9, then VP8, then the generic WebM, then MP4 (Safari). */
export const RECORDING_MIME_CANDIDATES: readonly string[] = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
];

/** First candidate the browser reports as recordable; `null` lets `MediaRecorder` choose its own default. */
export function pickRecordingMime(isTypeSupported: (mime: string) => boolean): string | null {
  for (const mime of RECORDING_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {
      /* a broken probe counts as "not supported" */
    }
  }
  return null;
}

export function isWebmMime(mime: string): boolean {
  return /^(video|audio)\/webm\b/i.test(mime);
}

export function recordingExtension(mime: string): 'webm' | 'mp4' {
  return /^(video|audio)\/mp4\b/i.test(mime) ? 'mp4' : 'webm';
}

/** `aedes-recording-20260314-091530.webm`: no room name (the file may be shared elsewhere), local time. */
export function recordingFileName(at: Date, mime: string): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${String(at.getFullYear())}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `aedes-recording-${stamp}.${recordingExtension(mime)}`;
}

/** `m:ss` under an hour, `h:mm:ss` from one hour (the recording timer). Negative or non-finite values read `0:00`. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h)}:${String(m).padStart(2, '0')}:${ss}` : `${String(m)}:${ss}`;
}

/**
 * PNG snapshots of tile videos and of the whole room, drawn on a canvas and handed to the user as a download. Nothing
 * leaves the browser. Videos without a decoded frame are skipped; a tainted canvas (`SecurityError`) is reported.
 */
export const SNAPSHOT_MAX_SIDE = 4096;
const ROOM_CELL_W = 960;
const ROOM_CELL_H = 540;

export type SnapshotResult = { ok: true; blob: Blob } | { ok: false; reason: 'no-frame' | 'tainted' | 'failed' };

export interface SnapshotDeps {
  createCanvas?: (width: number, height: number) => HTMLCanvasElement;
}

function makeCanvas(deps: SnapshotDeps | undefined, w: number, h: number): HTMLCanvasElement {
  if (deps?.createCanvas) return deps.createCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function videoHasFrame(video: HTMLVideoElement | null): video is HTMLVideoElement {
  return video !== null && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((b) => {
        resolve(b);
      }, 'image/png');
    } catch (e: unknown) {
      reject(e instanceof Error ? e : new Error('toBlob'));
    }
  });
}

function classifyError(e: unknown): 'tainted' | 'failed' {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'SecurityError' ? 'tainted' : 'failed';
}

async function finish(canvas: HTMLCanvasElement): Promise<SnapshotResult> {
  try {
    const blob = await toBlob(canvas);
    return blob ? { ok: true, blob } : { ok: false, reason: 'failed' };
  } catch (e: unknown) {
    return { ok: false, reason: classifyError(e) };
  }
}

/** Intrinsic size capped to `SNAPSHOT_MAX_SIDE`. */
export function snapshotSize(w: number, h: number): { width: number; height: number } {
  const scale = Math.min(1, SNAPSHOT_MAX_SIDE / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

export async function snapshotVideo(video: HTMLVideoElement | null, deps?: SnapshotDeps): Promise<SnapshotResult> {
  if (!videoHasFrame(video)) return { ok: false, reason: 'no-frame' };
  const { width, height } = snapshotSize(video.videoWidth, video.videoHeight);
  try {
    const canvas = makeCanvas(deps, width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, reason: 'failed' };
    ctx.drawImage(video, 0, 0, width, height);
    return await finish(canvas);
  } catch (e: unknown) {
    return { ok: false, reason: classifyError(e) };
  }
}

/** Composes the videos that have a frame in a grid (cells of 960x540, each video letterboxed). */
export async function snapshotRoom(videos: readonly (HTMLVideoElement | null)[], deps?: SnapshotDeps): Promise<SnapshotResult> {
  const ready = videos.filter(videoHasFrame);
  if (ready.length === 0) return { ok: false, reason: 'no-frame' };
  const cols = Math.ceil(Math.sqrt(ready.length));
  const rows = Math.ceil(ready.length / cols);
  try {
    const shrink = Math.min(1, SNAPSHOT_MAX_SIDE / (Math.max(cols, rows) * ROOM_CELL_W));
    const cellW = Math.max(1, Math.floor(ROOM_CELL_W * shrink));
    const cellH = Math.max(1, Math.floor(ROOM_CELL_H * shrink));
    const canvas = makeCanvas(deps, cols * cellW, rows * cellH);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, reason: 'failed' };
    ready.forEach((v, i) => {
      const scale = Math.min(cellW / v.videoWidth, cellH / v.videoHeight);
      const w = Math.round(v.videoWidth * scale);
      const h = Math.round(v.videoHeight * scale);
      const x = (i % cols) * cellW + Math.round((cellW - w) / 2);
      const y = Math.floor(i / cols) * cellH + Math.round((cellH - h) / 2);
      ctx.drawImage(v, x, y, w, h);
    });
    return await finish(canvas);
  } catch (e: unknown) {
    return { ok: false, reason: classifyError(e) };
  }
}

/** `<slug>-<kind>-YYYYMMDD-HHMMSS.png`, the slug reduced to `[a-z0-9_-]`. */
export function snapshotFileName(slug: string | null, kind: string, at: Date): string {
  const clean = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${String(at.getFullYear())}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return [clean(slug ?? '') || 'aedes', clean(kind) || 'snapshot', stamp].join('-') + '.png';
}

/**
 * Starts the download through a temporary anchor and always revokes the object URL: at once for small files (snapshots),
 * or after `revokeAfterMs` for big ones (recordings), which a browser may still be streaming to disk.
 */
export function downloadBlob(blob: Blob, fileName: string, doc: Document = document, revokeAfterMs = 0): void {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  try {
    a.href = url;
    a.download = fileName;
    a.rel = 'noopener';
    doc.body.appendChild(a);
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, Math.max(0, revokeAfterMs));
  }
}

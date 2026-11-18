/** Fullscreen helpers with WebKit fallbacks (iOS Safari only fullscreens `<video>` through `webkitEnterFullscreen`). */
interface FsElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
  webkitEnterFullscreen?: () => void;
  webkitSupportsFullscreen?: boolean;
}
interface FsDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

export function fullscreenElement(doc: Document = document): Element | null {
  return doc.fullscreenElement ?? (doc as FsDocument).webkitFullscreenElement ?? null;
}

export function isFullscreenSupported(el: HTMLElement | null): boolean {
  if (!el) return false;
  const e = el as FsElement;
  if (typeof e.requestFullscreen === 'function' || typeof e.webkitRequestFullscreen === 'function') return true;
  return typeof e.webkitEnterFullscreen === 'function' && e.webkitSupportsFullscreen !== false;
}

/** True while `el` (or, with no element, anything) is fullscreen. */
export function isFullscreenActive(el: HTMLElement | null, doc: Document = document): boolean {
  const current = fullscreenElement(doc);
  return el ? current === el : current !== null;
}

export type FullscreenResult = { ok: true; active: boolean } | { ok: false; reason: 'unsupported' | 'denied' | 'failed' };

export async function toggleFullscreen(el: HTMLElement | null, doc: Document = document): Promise<FullscreenResult> {
  if (!el || !isFullscreenSupported(el)) return { ok: false, reason: 'unsupported' };
  const e = el as FsElement;
  const d = doc as FsDocument;
  try {
    const exit = async (): Promise<void> => {
      if (typeof d.exitFullscreen === 'function') await d.exitFullscreen();
      else await d.webkitExitFullscreen?.();
    };
    if (isFullscreenActive(el, doc)) {
      await exit();
      return { ok: true, active: false };
    }
    // Another element (for example a tile video) is fullscreen: leave it first.
    if (fullscreenElement(doc) !== null) await exit();
    if (typeof e.requestFullscreen === 'function') await e.requestFullscreen();
    else if (typeof e.webkitRequestFullscreen === 'function') await e.webkitRequestFullscreen();
    else e.webkitEnterFullscreen?.();
    return { ok: true, active: true };
  } catch (error: unknown) {
    const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
    return { ok: false, reason: name === 'NotAllowedError' || name === 'TypeError' ? 'denied' : 'failed' };
  }
}

/** Calls `cb` on every fullscreen change (Esc included). Returns the function that removes the listeners. */
export function subscribeFullscreen(cb: () => void, doc: Document = document): () => void {
  doc.addEventListener('fullscreenchange', cb);
  doc.addEventListener('webkitfullscreenchange', cb);
  return () => {
    doc.removeEventListener('fullscreenchange', cb);
    doc.removeEventListener('webkitfullscreenchange', cb);
  };
}

/**
 * Picture-in-picture helpers (plain TypeScript, no React). Every API is optional and detected at run time: a missing
 * API yields `{ ok: false, reason: 'unsupported' }` (or `false` from the `is*Supported` probes), never an exception;
 * rejected promises (`NotAllowedError`, `InvalidStateError`, missing gesture) are mapped to a `PipResult`.
 */

export type PipFailure = 'unsupported' | 'denied' | 'no-video' | 'failed';
export type PipResult = { ok: true; active: boolean } | { ok: false; reason: PipFailure };

interface PipDocument {
  pictureInPictureEnabled?: boolean;
  pictureInPictureElement?: Element | null;
  exitPictureInPicture?: () => Promise<void>;
}
interface PipVideo extends Omit<HTMLVideoElement, "requestPictureInPicture"> {
  requestPictureInPicture?: () => Promise<PictureInPictureWindow>;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
}

function classify(error: unknown): PipFailure {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed';
}

function hasFrame(video: HTMLVideoElement): boolean {
  return video.videoWidth > 0 && video.videoHeight > 0;
}

/** True when `video` can enter picture-in-picture (standard API, or the WebKit presentation mode on iOS/Safari). */
export function isVideoPipSupported(video: HTMLVideoElement | null, doc: Document = document): boolean {
  if (!video) return false;
  const v = video as unknown as PipVideo;
  if ((doc as PipDocument).pictureInPictureEnabled === true && typeof v.requestPictureInPicture === 'function') return true;
  return typeof v.webkitSetPresentationMode === 'function' && v.webkitSupportsPresentationMode?.('picture-in-picture') === true;
}

export function isVideoInPip(video: HTMLVideoElement | null, doc: Document = document): boolean {
  if (!video) return false;
  return (doc as PipDocument).pictureInPictureElement === video || (video as unknown as PipVideo).webkitPresentationMode === 'picture-in-picture';
}

/**
 * Enters or leaves picture-in-picture for one tile video. The tiles carry `disablePictureInPicture` (no browser
 * overlay button): it is lifted only for the duration of the request.
 */
export async function toggleVideoPip(video: HTMLVideoElement | null, doc: Document = document): Promise<PipResult> {
  if (!video) return { ok: false, reason: 'no-video' };
  if (!isVideoPipSupported(video, doc)) return { ok: false, reason: 'unsupported' };
  const v = video as unknown as PipVideo;
  const d = doc as PipDocument;
  try {
    if (isVideoInPip(video, doc)) {
      if (d.pictureInPictureElement === video && typeof d.exitPictureInPicture === 'function') await d.exitPictureInPicture();
      else v.webkitSetPresentationMode?.('inline');
      return { ok: true, active: false };
    }
    if (!hasFrame(video)) return { ok: false, reason: 'no-video' };
    const had = video.disablePictureInPicture;
    video.disablePictureInPicture = false;
    try {
      if (d.pictureInPictureEnabled === true && typeof v.requestPictureInPicture === 'function') await v.requestPictureInPicture();
      else v.webkitSetPresentationMode?.('picture-in-picture');
    } finally {
      video.disablePictureInPicture = had;
    }
    return { ok: true, active: true };
  } catch (error: unknown) {
    return { ok: false, reason: classify(error) };
  }
}

/** True when the page runs inside a frame (embed). Cross-origin access to `top` throws: that also means embedded. */
export function isEmbeddedPage(win: Window = window): boolean {
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

interface PipWindowApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

export interface DocumentPipOptions {
  win?: Window;
  /** Overrides the embed probe (tests). */
  embedded?: () => boolean;
  width?: number;
  height?: number;
  /**
   * Makes the root of the floating window follow the theme of the page and returns the function that stops following (called when the window
   * closes). Without it only `data-theme` is copied once, which loses the colours a theme sets.
   */
  followTheme?: (root: HTMLElement) => () => void;
}

export type DocumentPipFailure = 'unsupported' | 'embedded' | 'denied' | 'failed' | 'cancelled';
export type DocumentPipResult = { ok: true } | { ok: false; reason: DocumentPipFailure };

/**
 * Document Picture-in-Picture (Chromium). It owns the floating window and a container element of its own inside it
 * (`data-doc-pip`); it never moves nodes it does not own. The caller renders the compact room view into
 * `getContainer()` (React: `createPortal`). Same-origin style sheets only are copied. When the user closes the window
 * (`pagehide`) the container is dropped and subscribers are told. Disabled when the page is embedded.
 */
export class DocumentPip {
  private readonly win: Window;
  private readonly isEmbedded: () => boolean;
  private pip: Window | null = null;
  private container: HTMLElement | null = null;
  private stopTheme: (() => void) | null = null;
  private stopLocale: (() => void) | null = null;
  private pending: Promise<DocumentPipResult> | null = null;
  private generation = 0;
  private readonly listeners = new Set<() => void>();
  private readonly onPageHide = (): void => {
    this.teardown();
  };

  constructor(private readonly opts: DocumentPipOptions = {}) {
    this.win = opts.win ?? window;
    this.isEmbedded = opts.embedded ?? (() => isEmbeddedPage(this.win));
  }

  private api(): PipWindowApi | null {
    const api = (this.win as unknown as { documentPictureInPicture?: PipWindowApi }).documentPictureInPicture;
    return api && typeof api.requestWindow === 'function' ? api : null;
  }

  /** The action is offered only when the API exists and the page is not embedded. */
  isSupported(): boolean {
    return this.api() !== null && !this.isEmbedded();
  }

  isOpen(): boolean {
    return this.pip !== null;
  }

  /** The container inside the floating window, or null while closed. Stable for the life of one window. */
  getContainer(): HTMLElement | null {
    return this.container;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  /** A second call while the first is in flight returns the same promise. */
  open(): Promise<DocumentPipResult> {
    if (this.isEmbedded()) return Promise.resolve({ ok: false, reason: 'embedded' });
    const api = this.api();
    if (!api) return Promise.resolve({ ok: false, reason: 'unsupported' });
    if (this.pip) return Promise.resolve({ ok: true });
    this.pending ??= this.doOpen(api);
    return this.pending;
  }

  private async doOpen(api: PipWindowApi): Promise<DocumentPipResult> {
    const gen = ++this.generation;
    try {
      const pip = await api.requestWindow({ width: this.opts.width ?? 420, height: this.opts.height ?? 320 });
      if (gen !== this.generation) {
        try {
          pip.close();
        } catch {
          /* already gone */
        }
        return { ok: false, reason: 'cancelled' };
      }
      this.copyStyles(pip);
      this.stopLocale = this.followLocale(pip);
      const container = pip.document.createElement('div');
      container.setAttribute('data-doc-pip', '');
      pip.document.body.appendChild(container);
      pip.addEventListener('pagehide', this.onPageHide);
      this.pip = pip;
      this.container = container;
      if (this.opts.followTheme !== undefined) {
        this.stopTheme = this.opts.followTheme(pip.document.documentElement);
      } else {
        const theme = this.win.document.documentElement.getAttribute('data-theme');
        if (theme !== null) pip.document.documentElement.setAttribute('data-theme', theme);
      }
      this.emit();
      return { ok: true };
    } catch (error: unknown) {
      const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
      return { ok: false, reason: name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed' };
    } finally {
      if (gen === this.generation) this.pending = null;
    }
  }

  /**
   * The floating window is a document of its own: without `lang` and `dir` the text of an RTL language would be laid out left to right and the
   * browser would pick fonts and hyphenation for the wrong language. Copied now and again whenever the page changes them (language switch).
   */
  private followLocale(pip: Window): () => void {
    const from = this.win.document.documentElement;
    const to = pip.document.documentElement;
    const copy = (): void => {
      for (const name of ['lang', 'dir']) {
        const value = from.getAttribute(name);
        if (value === null) to.removeAttribute(name);
        else to.setAttribute(name, value);
      }
    };
    copy();
    if (typeof MutationObserver === 'undefined') return () => undefined;
    const observer = new MutationObserver(copy);
    observer.observe(from, { attributes: true, attributeFilter: ['lang', 'dir'] });
    return () => {
      observer.disconnect();
    };
  }

  /** Same-origin sheets only: a cross-origin sheet throws on `cssRules` and is skipped. */
  private copyStyles(pip: Window): void {
    for (const sheet of Array.from(this.win.document.styleSheets)) {
      try {
        if (sheet.href !== null && new URL(sheet.href, this.win.location.href).origin !== this.win.location.origin) continue;
        const css = Array.from(sheet.cssRules)
          .map((r) => r.cssText)
          .join('\n');
        const style = pip.document.createElement('style');
        style.textContent = css;
        pip.document.head.appendChild(style);
      } catch {
        continue;
      }
    }
  }

  /** Drops the window state (idempotent); returns the window that was open. */
  private teardown(): Window | null {
    const pip = this.pip;
    if (!pip) return null;
    pip.removeEventListener('pagehide', this.onPageHide);
    this.pip = null;
    this.container = null;
    this.stopTheme?.();
    this.stopTheme = null;
    this.stopLocale?.();
    this.stopLocale = null;
    this.emit();
    return pip;
  }

  /** Closes the window; also cancels an open in flight. */
  close(): void {
    this.generation++;
    this.pending = null;
    const pip = this.teardown();
    try {
      pip?.close();
    } catch {
      /* window already gone */
    }
  }

  /** Room exit / unmount: closes the window and drops subscribers. */
  dispose(): void {
    this.close();
    this.listeners.clear();
  }
}

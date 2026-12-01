/**
 * The iframe of a room and the embedding side of the redirect bridge. Shared by the two entry points (`iframe-api.ts`,
 * `widget.ts`); it registers nothing on `window`, so loading one entry point never defines the global of the other.
 */
import { IFRAME_ALLOW, REDIRECT_ACK_MESSAGE, REDIRECT_MESSAGE, isMessageId, isRecord, parseHttpUrl } from './common';

export interface RoomFrame {
  readonly iframe: HTMLIFrameElement;
  destroy(): void;
}

export interface RoomFrameOptions {
  parent: Element;
  title: string;
  width: string;
  height: string;
  onRedirect?: ((url: string) => void) | undefined;
  onError?: ((error: { code: 'frame_blocked' }) => void) | undefined;
}

const LENGTH_RE = /^\d{1,5}(?:\.\d{1,3})?(?:px|%|vw|vh|vmin|vmax|em|rem)?$/;

/**
 * A CSS length for the width/height of the iframe: a number is pixels, a string needs its unit (`70vh`, `100%`); anything odd
 * falls back. The result goes to the CSSOM (`style.setProperty`): the `width`/`height` attributes of an iframe only know pixels.
 */
export function cleanLength(value: unknown, fallback: string): string {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 && value <= 20_000 ? `${Math.round(value)}px` : fallback;
  if (typeof value === 'string' && LENGTH_RE.test(value.trim())) {
    const s = value.trim();
    return /^[\d.]+$/.test(s) ? `${s}px` : s;
  }
  return fallback;
}

/**
 * Host side of the redirect bridge: acks and executes `aedes:redirect` messages of this iframe. The message counts only if
 * it comes from the window of this iframe AND from the Aedes origin; the URL must be http(s). The ack goes first, to the
 * Aedes origin only (never `*`). Returns the function that removes the listener.
 */
export function attachRedirectHost(
  iframe: HTMLIFrameElement,
  origin: string,
  onRedirect: ((url: string) => void) | undefined,
  win: Window = window,
): () => void {
  const handler = (event: MessageEvent): void => {
    if (event.origin !== origin || event.source === null || event.source !== iframe.contentWindow) return;
    const data: unknown = event.data;
    if (!isRecord(data) || data['type'] !== REDIRECT_MESSAGE || !isMessageId(data['id'])) return;
    const url = parseHttpUrl(data['url']);
    if (url === null) return;
    try {
      event.source.postMessage({ type: REDIRECT_ACK_MESSAGE, id: data['id'] }, origin);
    } catch {
      /* the frame went away */
    }
    (onRedirect ?? ((u: string) => { win.location.assign(u); }))(url.href);
  };
  win.addEventListener('message', handler);
  return () => {
    win.removeEventListener('message', handler);
  };
}

/** Builds the iframe, appends it and wires the redirect host and the CSP report. `destroy` undoes all of it. */
export function createRoomFrame(origin: string, url: string, options: RoomFrameOptions): RoomFrame {
  const doc = options.parent.ownerDocument;
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('allow', IFRAME_ALLOW);
  iframe.setAttribute('title', options.title);
  iframe.allowFullscreen = true;
  iframe.style.setProperty('border', '0'); // CSSOM: allowed under a strict host style-src, and it understands every CSS unit
  iframe.style.setProperty('width', options.width);
  iframe.style.setProperty('height', options.height);
  iframe.src = url;
  const detachRedirect = attachRedirectHost(iframe, origin, options.onRedirect);
  const onViolation = (event: SecurityPolicyViolationEvent): void => {
    if (!/^(?:frame-src|child-src)/.test(event.violatedDirective)) return;
    if (!event.blockedURI.startsWith(origin)) return;
    options.onError?.({ code: 'frame_blocked' });
  };
  doc.addEventListener('securitypolicyviolation', onViolation);
  options.parent.appendChild(iframe);
  let destroyed = false;
  return {
    iframe,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      detachRedirect();
      doc.removeEventListener('securitypolicyviolation', onViolation);
      iframe.remove();
    },
  };
}

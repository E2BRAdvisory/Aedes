/**
 * Redirect bridge, in-app side (01 section 5.11). When the room runs inside a frame and has to send the user somewhere
 * else (the redirect URL after leaving), it asks the embedding page first: it posts `{type:'aedes:redirect', url, id}` to the
 * parent and waits 500 ms for `{type:'aedes:redirect-ack', id}`; without the ack it navigates itself.
 *
 * Rules:
 *  - the `targetOrigin` is never `*`: the message goes to each origin the parent may have (see `resolveEmbedOrigins`) and the
 *    browser delivers it only to the one that matches;
 *  - an ack counts only if it comes from the parent window, from one of those origins, with the id of the request;
 *  - the posted URL is http(s) without credentials and never carries a `#clavis` fragment (nothing derived from the room
 *    key leaves the page, 02 section 2.6).
 * The embedder side (the one that acks and navigates) lives in `iframe-api.ts`.
 */
import { REDIRECT_ACK_MESSAGE, REDIRECT_MESSAGE, framedParent, isMessageId, isRecord, parseHttpUrl } from './common';

/** How long the parent has to acknowledge before the page navigates by itself. */
export const REDIRECT_ACK_TIMEOUT_MS = 500;

export type RedirectOutcome =
  /** The parent acknowledged and takes over the navigation. */
  | 'acknowledged'
  /** No frame, no known parent origin or no ack in time: this page navigated itself. */
  | 'navigated'
  /** The URL is not an http(s) URL: nothing was sent and nothing navigated. */
  | 'rejected';

/** The members of `window` the bridge uses (tests pass a stand-in). */
export type BridgeWindow = Pick<Window, 'parent' | 'location' | 'addEventListener' | 'removeEventListener'> & {
  document?: Pick<Document, 'referrer'>;
};

export interface RedirectOptions {
  win?: BridgeWindow;
  /**
   * Origins the operator configured for embedding (`http.embed.origins`). When present they are an allow-list: the parent
   * origin the browser reports must be one of them. Without it the origin the browser reports is used on its own.
   */
  origins?: readonly string[];
  timeoutMs?: number;
  /** Navigation of this page when the parent does not answer. Default `location.assign`. */
  navigate?: (url: string) => void;
  newId?: () => string;
}

/** The normalised URL to post, or `null`. A fragment that mentions the room key is removed first. */
export function sanitizeRedirectUrl(raw: unknown): string | null {
  const url = parseHttpUrl(raw);
  if (url === null) return null;
  if (/clavis/i.test(url.hash)) url.hash = '';
  return url.href;
}

function originOf(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The origins the embedding page can have, most reliable first:
 *  1. `location.ancestorOrigins[0]` (Chromium, Safari): the browser's own statement about the parent;
 *  2. the origin of `document.referrer` (Firefox; it depends on the referrer policy of the embedding page).
 * When the operator list is given the result is cut to it (and equals it when the browser reports nothing).
 */
export function resolveEmbedOrigins(win: BridgeWindow, configured?: readonly string[]): string[] {
  const reported: string[] = [];
  try {
    const ancestors = (win.location as unknown as { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins;
    const first = ancestors?.[0];
    if (first !== undefined) {
      const o = originOf(first);
      if (o !== null) reported.push(o);
    }
  } catch {
    /* hidden by the browser */
  }
  if (reported.length === 0) {
    try {
      const ref = win.document?.referrer ?? '';
      const o = ref === '' ? null : originOf(ref);
      if (o !== null) reported.push(o);
    } catch {
      /* ignore */
    }
  }
  if (configured === undefined || configured.length === 0) return [...new Set(reported)];
  const allowed = [...new Set(configured.map(originOf).filter((o): o is string => o !== null))];
  return reported.length === 0 ? allowed : reported.filter((o) => allowed.includes(o));
}

let counter = 0;
function defaultId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  counter += 1;
  return `r${Date.now().toString(36)}${counter.toString(36)}`;
}

/** An ack for this request: a plain object with the ack type and the id. */
function isAck(data: unknown, id: string): boolean {
  return isRecord(data) && data['type'] === REDIRECT_ACK_MESSAGE && isMessageId(data['id']) && data['id'] === id;
}

/**
 * Sends the user to `rawUrl`: through the embedding page when there is one and it answers within the timeout, otherwise
 * by navigating this page. Resolves with what happened; rejects only when the navigation of this page itself throws.
 */
export function requestRedirect(rawUrl: string, options: RedirectOptions = {}): Promise<RedirectOutcome> {
  const win: BridgeWindow = options.win ?? window;
  const url = sanitizeRedirectUrl(rawUrl);
  if (url === null) return Promise.resolve('rejected');
  const go = options.navigate ?? ((u: string) => { win.location.assign(u); });
  const parent = framedParent(win as Window);
  const origins = parent === null ? [] : resolveEmbedOrigins(win, options.origins);
  if (parent === null || origins.length === 0) {
    try {
      go(url);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('navigation failed'));
    }
    return Promise.resolve('navigated');
  }
  const id = options.newId?.() ?? defaultId();
  return new Promise<RedirectOutcome>((resolve, reject) => {
    let settled = false;
    const settle = (outcome: RedirectOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      try {
        if (outcome === 'navigated') go(url);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('navigation failed'));
        return;
      }
      resolve(outcome);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== parent || !origins.includes(event.origin) || !isAck(event.data, id)) return;
      settle('acknowledged');
    };
    const timer = setTimeout(() => {
      settle('navigated');
    }, options.timeoutMs ?? REDIRECT_ACK_TIMEOUT_MS);
    win.addEventListener('message', onMessage);
    for (const origin of origins) {
      try {
        parent.postMessage({ type: REDIRECT_MESSAGE, url, id }, origin);
      } catch {
        /* a refused origin is the same as no answer */
      }
    }
  });
}

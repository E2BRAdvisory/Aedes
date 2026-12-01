/**
 * `AedesIframeApi`: embeds an Aedes room in another page (separate entry point, `/embed/iframe-api.js`, public URL).
 *
 *   <script src="https://meet.example.org/embed/iframe-api.js"></script>
 *   <script>new AedesIframeApi('meet.example.org', { room: 'standup', name: 'Ada', audio: false, parentNode: document.body });</script>
 *
 * The iframe delegates camera, microphone, screen capture and the other room features (`IFRAME_ALLOW`). The embedding
 * page is also the other half of the redirect bridge: it acknowledges `aedes:redirect` from this iframe and then navigates
 * (or calls `onRedirect`).
 *
 * Host page CSP: the page needs the Aedes origin in `frame-src`/`child-src`. Nothing here needs `script-src` or
 * `style-src` exceptions (no inline script or style attribute: sizes are attributes, the border goes through the CSSOM);
 * a frame the CSP blocks is reported through `onError`.
 */
import { buildJoinUrl, isValidRoomId, parseDomain, pickJoinOptions, type JoinOptions } from './common';
import { cleanLength, createRoomFrame, type RoomFrame } from './roomFrame';

export { attachRedirectHost, cleanLength, createRoomFrame, type RoomFrame, type RoomFrameOptions } from './roomFrame';

export interface AedesIframeOptions extends JoinOptions {
  /** Room id (required). */
  room: string;
  /** Number of pixels or a CSS length; default `100%`. */
  width?: number | string;
  /** Number of pixels or a CSS length; default `640px`. */
  height?: number | string;
  /** Element the iframe is appended to; default `document.body`. */
  parentNode?: Element;
  /** `title` of the iframe (accessible name). */
  title?: string;
  /** Called with the URL the room asks the page to open; default: `window.location.assign`. */
  onRedirect?: (url: string) => void;
  /** The frame could not be shown (blocked by the Content-Security-Policy of this page). */
  onError?: (error: { code: 'frame_blocked' }) => void;
}

/** The embedded room. `iframe` is the element; `destroy()` removes it and every listener (the room is left). */
export class AedesIframeApi {
  readonly iframe: HTMLIFrameElement;
  readonly origin: string;
  readonly url: string;
  private readonly frame: RoomFrame;

  /**
   * @param domain `host[:port]` or an https URL of the Aedes deployment (http only for localhost)
   * @throws TypeError when the domain, the room id or the parent node is not usable
   */
  constructor(domain: string, options: AedesIframeOptions) {
    const origin = parseDomain(domain);
    if (origin === null) throw new TypeError('AedesIframeApi: "domain" must be a host name or an https URL');
    if (!isValidRoomId(options.room)) throw new TypeError('AedesIframeApi: "room" is not a valid room id');
    const parent = options.parentNode ?? (typeof document === 'undefined' ? null : document.body);
    if (parent === null || typeof parent.appendChild !== 'function') throw new TypeError('AedesIframeApi: no "parentNode" to append the iframe to');
    this.origin = origin;
    this.url = buildJoinUrl(origin, options.room, pickJoinOptions({ ...options }));
    this.frame = createRoomFrame(origin, this.url, {
      parent,
      title: typeof options.title === 'string' && options.title.trim() !== '' ? options.title.trim().slice(0, 120) : 'Aedes video room',
      width: cleanLength(options.width, '100%'),
      height: cleanLength(options.height, '640px'),
      onRedirect: options.onRedirect,
      onError: options.onError,
    });
    this.iframe = this.frame.iframe;
  }

  destroy(): void {
    this.frame.destroy();
  }
}

declare global {
  interface Window {
    AedesIframeApi?: typeof AedesIframeApi;
  }
}

if (typeof window !== 'undefined') window.AedesIframeApi ??= AedesIframeApi;

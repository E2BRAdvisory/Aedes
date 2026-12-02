import type { BrowserContext, Page, Request, WebSocket } from '@playwright/test';

/** One WebSocket frame of the signaling connection as the browser sent or received it (what the server saw, or sent). */
export interface WireFrame {
  readonly dir: 'sent' | 'received';
  /** `type` of the JSON envelope, or `''` when the frame is not an envelope. */
  readonly type: string;
  readonly raw: string;
}

export interface Wire {
  readonly frames: WireFrame[];
  /** Frames of the given direction and type. */
  of(dir: 'sent' | 'received', type: string): WireFrame[];
  /** Every frame, both directions, as one string (for "this text never travelled" assertions). */
  all(): string;
}

function typeOf(raw: string): string {
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v === 'object' && v !== null && 'type' in v && typeof v.type === 'string') return v.type;
  } catch {
    /* binary or not JSON */
  }
  return '';
}

/**
 * Records the frames of the signaling WebSocket of a page (Chrome DevTools Protocol, through Playwright). Call it BEFORE the
 * page opens the room: only connections opened afterwards are seen. The frames are exactly the bytes the page wrote to and
 * read from the server, so "the server never saw X" is "X is in no frame of any page" (the server has no other source).
 */
export function tapWire(page: Page): Wire {
  const frames: WireFrame[] = [];
  const add = (dir: 'sent' | 'received') => (data: { payload: string | Buffer }) => {
    const raw = typeof data.payload === 'string' ? data.payload : data.payload.toString('latin1');
    frames.push({ dir, type: typeOf(raw), raw });
  };
  page.on('websocket', (ws: WebSocket) => {
    if (!ws.url().includes('/ws')) return;
    ws.on('framesent', add('sent'));
    ws.on('framereceived', add('received'));
  });
  return {
    frames,
    of: (dir, type) => frames.filter((f) => f.dir === dir && f.type === type),
    all: () => frames.map((f) => f.raw).join('\n'),
  };
}

/** What a page sent over HTTP: URL, headers and body of every request, as one string per request (for "this never left" assertions). */
export function tapRequests(page: Page): { all(): string } {
  const seen: string[] = [];
  page.on('request', (r: Request) => {
    seen.push(`${r.method()} ${r.url()}\n${JSON.stringify(r.headers())}\n${r.postData() ?? ''}`);
  });
  return { all: () => seen.join('\n') };
}

declare global {
  interface Window {
    __aedesDcs?: RTCDataChannel[];
  }
}

/** Records every DataChannel the page creates (install before the first navigation, after the pc tap). */
export async function installDataChannelSpy(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const proto = window.RTCPeerConnection.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the right `this` below
    const original = proto.createDataChannel;
    proto.createDataChannel = function (this: RTCPeerConnection, label: string, init?: RTCDataChannelInit) {
      const channel = original.call(this, label, init);
      (window.__aedesDcs ??= []).push(channel);
      return channel;
    };
  });
}

/** Closes the `reliable-collab` channels of the page: chat, whiteboard and captions then go through the server relay (the fallback of 02 section 7). */
export function closeCollabChannels(page: Page): Promise<number> {
  return page.evaluate(() => {
    let n = 0;
    for (const dc of window.__aedesDcs ?? []) {
      if (dc.label === 'reliable-collab' && dc.readyState !== 'closed') {
        dc.close();
        n++;
      }
    }
    return n;
  });
}

declare global {
  interface Window {
    __say?: (text: string) => void;
    __speechStarted?: boolean;
  }
}

/**
 * Gives every page of the context a recogniser for the Web Speech API (headless Chromium has none): `SpeechRecognition` and
 * `webkitSpeechRecognition` are a small class whose result a test pushes with `say(page, text)` as a final transcript.
 */
export async function installSpeechStub(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    class FakeRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: ((e: unknown) => void) | null = null;
      onend: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      start(): void {
        window.__speechStarted = true;
        window.__say = (text: string) => {
          const alternative = Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal: true });
          this.onresult?.({ resultIndex: 0, results: [alternative] });
        };
        setTimeout(() => {
          this.onstart?.({});
        }, 0);
      }
      stop(): void {
        /* nothing to release */
      }
      abort(): void {
        setTimeout(() => {
          this.onend?.({});
        }, 0);
      }
    }
    Object.assign(window, { SpeechRecognition: FakeRecognition, webkitSpeechRecognition: FakeRecognition });
  });
}

/** Pushes a final transcript through the stub recogniser of the page (after the captions were started there). */
export function say(page: Page, text: string): Promise<void> {
  return page.evaluate((t) => {
    if (window.__say === undefined) throw new Error('the speech stub was not started');
    window.__say(t);
  }, text);
}

/**
 * Chat extras of the room (P5-T03): the GIF search and the translation of a text. Pure TypeScript (no React, no stores).
 *
 *  - GIF: `GET /api/v1/gif/search|trending` with the api token of the session. The server already trims the results to the CDN
 *    allow-list; the client checks every URL again (`isGifCdnUrl`) because a message from another participant carries only what
 *    that participant's browser wrote: an image is fetched only from `GIFMediaHosts`, over https.
 *  - Translation: `translate.request` on the signaling socket (the text and the language code are checked before they leave).
 *
 * Every failure is an outcome, never an exception: `disabled` (the feature is off: the UI hides its buttons), `rate` (with the
 * server's retry hint) or `failed`.
 */
import { SignalingRequestError } from '../signaling/ack';
import { TranslateLangCodePattern, type ErrorBody, type ErrorCode } from '../signaling/protocol.gen';
import { isGifCdnUrl } from './gifUrl';
import type { SignalingClient } from '../signaling/SignalingClient';

export { isGifCdnUrl };
export const GIF_SEARCH_PATH = '/api/v1/gif/search';
export const GIF_TRENDING_PATH = '/api/v1/gif/trending';
/** Results per page (the server allows 1..50); enough to fill the panel and make it scroll. */
export const GIF_PAGE_SIZE = 12;
export const GIF_QUERY_MAX = 100;
const GIF_TIMEOUT_MS = 15_000;

export interface GifItem {
  readonly id: string;
  readonly title: string;
  /** The full GIF (what is sent in the message). */
  readonly url: string;
  /** The small one shown in the grid. */
  readonly previewUrl: string;
}
export interface GifPage {
  readonly items: GifItem[];
  /** `null` on the last page. */
  readonly nextPage: number | null;
  readonly attribution: string;
}

export type ExtraFailure =
  | { readonly ok: false; readonly reason: 'disabled' }
  | { readonly ok: false; readonly reason: 'rate'; readonly retryAfterMs: number | null }
  | { readonly ok: false; readonly reason: 'failed'; readonly code: ErrorCode | null };
export type ExtraOutcome<T> = { readonly ok: true; readonly value: T } | ExtraFailure;

const DISABLED_CODES: ReadonlySet<string> = new Set(['gif.disabled', 'translate.disabled', 'ai.disabled', 'ai.capability_disabled']);

function classify(code: string | null, status: number | null, retryAfterMs: number | null): ExtraFailure {
  if (code !== null && DISABLED_CODES.has(code)) return { ok: false, reason: 'disabled' };
  if (code === 'rate.limited' || status === 429) return { ok: false, reason: 'rate', retryAfterMs };
  return { ok: false, reason: 'failed', code: code as ErrorCode | null };
}

const hintOf = (detail: ErrorBody | undefined): number | null => (typeof detail?.retryAfterMs === 'number' && detail.retryAfterMs > 0 ? detail.retryAfterMs : null);

export interface ChatExtrasOptions {
  client: Pick<SignalingClient, 'request'>;
  /** Full `Authorization` value (`Bearer <apiToken>`) while a room is joined. Never logged or stored here. */
  authorization(): string | undefined;
  fetch?: typeof fetch;
  /** Request deadline. */
  timeoutMs?: number;
}

export interface ChatExtras {
  /** `query` empty or `null`: the trending page. */
  gifs(query: string | null, page: number, signal?: AbortSignal): Promise<ExtraOutcome<GifPage>>;
  translate(text: string, targetLanguage: string): Promise<ExtraOutcome<string>>;
}

function parseItem(raw: unknown): GifItem | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const url = r['url'];
  const preview = r['preview_url'];
  if (!isGifCdnUrl(url) || !isGifCdnUrl(preview)) return null;
  const id = typeof r['id'] === 'string' ? r['id'] : url;
  const title = typeof r['title'] === 'string' ? r['title'].slice(0, 200) : '';
  return { id, title, url, previewUrl: preview };
}

export function createChatExtras(options: ChatExtrasOptions): ChatExtras {
  const timeout = options.timeoutMs ?? GIF_TIMEOUT_MS;
  return {
    async gifs(query, page, signal) {
      const authorization = options.authorization();
      if (authorization === undefined) return { ok: false, reason: 'failed', code: 'auth.unauthorized' };
      const q = (query ?? '').trim();
      const params = new URLSearchParams({ limit: String(GIF_PAGE_SIZE), page: String(Math.max(1, Math.trunc(page))) });
      if (q !== '') params.set('q', Array.from(q).slice(0, GIF_QUERY_MAX).join(''));
      const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
      const abort = new AbortController();
      const onAbort = (): void => {
        abort.abort();
      };
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(onAbort, timeout);
      try {
        let res: Response;
        try {
          res = await fetchFn(`${q === '' ? GIF_TRENDING_PATH : GIF_SEARCH_PATH}?${params.toString()}`, {
            headers: { Authorization: authorization },
            signal: abort.signal,
            credentials: 'same-origin',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
          });
        } catch {
          return { ok: false, reason: 'failed', code: null };
        }
        if (!res.ok) {
          let code: string | null = null;
          let retry: number | null = null;
          try {
            const body = (await res.json()) as { code?: unknown; details?: { retryAfterMs?: unknown } } | null;
            if (typeof body?.code === 'string') code = body.code;
            const hint = body?.details?.retryAfterMs;
            if (typeof hint === 'number' && Number.isFinite(hint) && hint > 0) retry = hint;
          } catch {
            // not our JSON error: the status tells enough
          }
          if (retry === null) {
            const seconds = Number(res.headers.get('Retry-After'));
            if (Number.isFinite(seconds) && seconds > 0) retry = seconds * 1000;
          }
          return classify(code, res.status, retry);
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          return { ok: false, reason: 'failed', code: null };
        }
        const b = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
        const results = Array.isArray(b['results']) ? (b['results'] as unknown[]) : [];
        const items = results.map(parseItem).filter((i): i is GifItem => i !== null);
        const next = b['next_page'];
        const attribution = typeof b['attribution'] === 'string' && b['attribution'] !== '' ? b['attribution'].slice(0, 100) : 'Powered by KLIPY';
        return { ok: true, value: { items, nextPage: typeof next === 'number' && Number.isInteger(next) && next > 0 ? next : null, attribution } };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },

    async translate(text, targetLanguage) {
      if (text.trim() === '' || !new RegExp(TranslateLangCodePattern).test(targetLanguage)) return { ok: false, reason: 'failed', code: null };
      try {
        const response = await options.client.request('translate.request', { text, targetLanguage });
        const out = response.kind === 'ack' ? response.result?.text : undefined;
        if (typeof out !== 'string' || out === '') return { ok: false, reason: 'failed', code: null };
        return { ok: true, value: out };
      } catch (error) {
        if (error instanceof SignalingRequestError) return classify(error.code, null, hintOf(error.detail));
        return { ok: false, reason: 'failed', code: null };
      }
    },
  };
}

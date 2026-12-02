/**
 * Opt-in telemetry (P6-T12): Umami page counts and Sentry-style error reports. Both are OFF unless the operator turned them on, and neither
 * ever receives the room key (`#clavis`), chat text or display names (`telemetryScrub.ts` is the filter; the tests below it are the proof).
 *
 * Sources, all from the server:
 *  - Umami: `GET /stats` `{enabled, src, id}` (`stats.*` of the config). The server opens the CSP for exactly that origin, only while it is on.
 *  - Sentry: `GET /stats` `sentry: {dsn, environment?}` (absent when not configured), independent of `enabled`. The server opens `connect-src` for the DSN origin.
 *
 * This whole module is a chunk of its own: `TelemetryHost` loads it only when `/stats` says `enabled`, so a deployment without telemetry never pays for it.
 *
 * Third-party code is fetched on demand: nothing is requested before the config says so; the browser's Do Not Track and Global Privacy Control
 * signals switch everything off. A script that does not load (CSP, ad blocker, network) leaves the page as it was.
 */
import { parseDsn } from './telemetryDsn';
import type { startSentry as StartSentry } from './telemetrySentry';
import { scrubPath } from './telemetryScrub';

/** The Umami website id is a UUID. */
const UMAMI_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UmamiConfig {
  src: string;
  id: string;
}

export interface SentryConfig {
  dsn: string;
  environment?: string;
  release?: string;
}

export interface TelemetryConfig {
  umami: UmamiConfig | null;
  sentry: SentryConfig | null;
}

export const NO_TELEMETRY: TelemetryConfig = Object.freeze({ umami: null, sentry: null });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The body of `GET /stats` as an Umami config; anything incomplete or odd is `null`. The server validates too: this is the second look. */
export function parseStats(body: unknown): UmamiConfig | null {
  if (!isRecord(body) || body['enabled'] !== true) return null;
  const { src, id } = body;
  if (typeof src !== 'string' || typeof id !== 'string' || !UMAMI_ID.test(id) || src.length > 2048) return null;
  try {
    const u = new URL(src);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username !== '' || u.password !== '' || u.hash !== '') return null;
    return { src: u.href, id };
  } catch {
    return null;
  }
}

interface NavigatorPrivacy {
  doNotTrack?: string | null;
  globalPrivacyControl?: boolean;
}

/** True when the browser asks not to be tracked (Do Not Track or Global Privacy Control). */
export function trackingRefused(nav: object = navigator): boolean {
  const n = nav as unknown as NavigatorPrivacy;
  return n.doNotTrack === '1' || n.doNotTrack === 'yes' || n.globalPrivacyControl === true;
}

const SENTRY_ENV = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The `sentry` member of the body of `GET /stats`: `{dsn, environment?}`, independent of `enabled` (which is about Umami only). The DSN must have the
 * shape of a https Sentry DSN; an odd environment name is dropped, not trusted. Anything else is `null`.
 */
export function parseStatsSentry(body: unknown): SentryConfig | null {
  if (!isRecord(body)) return null;
  const raw = body['sentry'];
  if (!isRecord(raw)) return null;
  const { dsn, environment } = raw;
  if (typeof dsn !== 'string' || dsn.length > 2048 || parseDsn(dsn) === null) return null;
  return typeof environment === 'string' && SENTRY_ENV.test(environment) ? { dsn, environment } : { dsn };
}

/** The telemetry config for the body of `GET /stats` (`TelemetryHost` fetches it): Umami from `enabled/src/id`, Sentry from `sentry`, each on its own. */
export function configFromStats(body: unknown): TelemetryConfig {
  const umami = parseStats(body);
  const sentry = parseStatsSentry(body);
  return umami === null && sentry === null ? NO_TELEMETRY : { umami, sentry };
}

interface UmamiGlobal {
  track?: (payload: (props: Record<string, unknown>) => Record<string, unknown>) => void;
}

export interface TelemetryHandle {
  /** Counts a page view of `pathname` (reduced to its route template). A no-op until the script has loaded. */
  page(pathname: string): void;
  stop(): void;
}

export interface StartOptions {
  config?: TelemetryConfig;
  doc?: Document;
  win?: Window;
  nav?: object;
  /** Replaces the lazy loader of the Sentry module (tests). */
  loadSentry?: () => Promise<{ startSentry: typeof StartSentry }>;
}

const INERT: TelemetryHandle = { page: () => undefined, stop: () => undefined };

/**
 * Starts what the configuration asks for. With no configuration (or a refusing browser) nothing is loaded and nothing is requested.
 * Umami: a script tag with the page-view tracker's automatic mode OFF, so that the only thing it sends is what `page` hands it.
 */
export function startTelemetry(options: StartOptions = {}): TelemetryHandle {
  const config = options.config ?? NO_TELEMETRY;
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  if (trackingRefused(options.nav)) return INERT;
  if (config.umami === null && config.sentry === null) return INERT;

  let script: HTMLScriptElement | null = null;
  let loaded = false;
  let stopped = false;
  let pending: string | null = null;
  let stopSentry: (() => void) | null = null;

  const track = (pathname: string) => {
    try {
      const umami = (win as unknown as { umami?: UmamiGlobal }).umami;
      const path = scrubPath(pathname);
      // title and referrer are replaced: the page title can name the room, the referrer is another site's business
      umami?.track?.((props) => ({ ...props, url: path, title: path, referrer: '' }));
    } catch {
      /* telemetry must never break the page */
    }
  };

  if (config.umami !== null) {
    const el = doc.createElement('script');
    el.defer = true;
    el.src = config.umami.src;
    el.referrerPolicy = 'no-referrer';
    el.setAttribute('data-website-id', config.umami.id);
    el.setAttribute('data-auto-track', 'false');
    el.setAttribute('data-do-not-track', 'true');
    el.addEventListener('load', () => {
      loaded = true;
      if (!stopped && pending !== null) track(pending);
      pending = null;
    });
    el.addEventListener('error', () => {
      el.remove(); // blocked by the CSP, an ad blocker or the network: carry on without
      script = null;
    });
    doc.head.append(el);
    script = el;
  }

  if (config.sentry !== null) {
    const sentry = config.sentry;
    const load = options.loadSentry ?? (() => import('./telemetrySentry'));
    void load()
      .then((m) => {
        if (stopped) return;
        stopSentry = m.startSentry({ ...sentry, win });
      })
      .catch(() => undefined); // chunk blocked or offline
  }

  return {
    page(pathname) {
      if (stopped || config.umami === null) return;
      if (loaded) track(pathname);
      else pending = pathname; // the latest page waits for the script
    },
    stop() {
      stopped = true;
      script?.remove();
      script = null;
      stopSentry?.();
      stopSentry = null;
    },
  };
}

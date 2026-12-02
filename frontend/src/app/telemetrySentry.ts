/**
 * Browser error reporting to a Sentry-compatible endpoint (P6-T12). Loaded on demand by `telemetry.ts`, only when the operator configured it.
 *
 * It is not the Sentry SDK: the SDK records breadcrumbs (clicks, console output, requests) and error messages, which is exactly what must not
 * leave this page (chat, names, the room key). This module sends one small event per error with the error class and the code locations of its
 * stack (`telemetryScrub`), the template of the page route and two tags. No user, no cookies, no storage, no request data, no message.
 * A blocked request (CSP, ad blocker, offline) is ignored: reporting must never become an error of its own.
 */
import { parseDsn } from './telemetryDsn';
import { scrubStack, scrubUrl, type ScrubbedFrame } from './telemetryScrub';

export interface SentryOptions {
  dsn: string;
  environment?: string;
  release?: string;
  fetch?: typeof fetch;
  win?: Window;
  /** Events sent per page load; the rest are counted and dropped (a loop must not flood the service). */
  maxEvents?: number;
}

export { parseDsn, type ParsedDsn } from './telemetryDsn';

const TYPE = /^[A-Za-z0-9_$.]{1,60}$/;

export interface SentryEvent {
  event_id: string;
  timestamp: number;
  platform: 'javascript';
  level: 'error';
  environment: string;
  release?: string;
  exception: { values: [{ type: string; value: string; stacktrace: { frames: ScrubbedFrame[] } }] };
  request: { url: string };
  tags: { source: string };
}

/** The whole event for a thrown value. Everything in it is chosen here; nothing of the error but its class name and stack locations is copied. */
export function buildEvent(thrown: unknown, source: 'error' | 'unhandledrejection', pageUrl: string, options: Pick<SentryOptions, 'environment' | 'release'>, now = Date.now()): SentryEvent {
  const isError = thrown instanceof Error;
  const name = isError ? thrown.name : 'Error';
  const stack = isError ? thrown.stack : undefined;
  const message = isError ? thrown.message : undefined; // only to cut it out of the stack text: it never goes into the event
  const event: SentryEvent = {
    event_id: crypto.randomUUID().replaceAll('-', ''),
    timestamp: Math.floor(now / 1000),
    platform: 'javascript',
    level: 'error',
    environment: options.environment ?? 'production',
    exception: { values: [{ type: TYPE.test(name) ? name : 'Error', value: '', stacktrace: { frames: scrubStack(stack, message) } }] },
    request: { url: scrubUrl(pageUrl) },
    tags: { source },
  };
  if (options.release !== undefined) event.release = options.release;
  return event;
}

/** Sentry envelope: header, item header, payload (newline separated JSON). */
export function toEnvelope(event: SentryEvent, now = new Date()): string {
  return [JSON.stringify({ event_id: event.event_id, sent_at: now.toISOString() }), JSON.stringify({ type: 'event' }), JSON.stringify(event)].join('\n');
}

/** Starts reporting; returns the function that stops it. `null` when the DSN is not usable. */
export function startSentry(options: SentryOptions): (() => void) | null {
  const parsed = parseDsn(options.dsn);
  if (parsed === null) return null;
  const win = options.win ?? window;
  const send = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const max = options.maxEvents ?? 5;
  const seen = new Set<string>();
  let sent = 0;
  const report = (thrown: unknown, source: 'error' | 'unhandledrejection') => {
    try {
      if (sent >= max) return;
      const event = buildEvent(thrown, source, win.location.href, options);
      const frames = event.exception.values[0].stacktrace.frames;
      const top = frames[frames.length - 1];
      const key = `${event.exception.values[0].type}|${top?.filename ?? ''}|${top?.lineno ?? 0}|${top?.colno ?? 0}`;
      if (seen.has(key)) return;
      seen.add(key);
      sent++;
      void send(parsed.endpoint, {
        method: 'POST',
        body: toEnvelope(event),
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        keepalive: true,
      }).catch(() => undefined); // blocked or offline: nothing to do
    } catch {
      /* reporting must never throw */
    }
  };
  const onError = (event: ErrorEvent) => {
    report(event.error, 'error');
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    report(event.reason, 'unhandledrejection');
  };
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  return () => {
    win.removeEventListener('error', onError);
    win.removeEventListener('unhandledrejection', onRejection);
  };
}

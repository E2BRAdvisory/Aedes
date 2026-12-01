/**
 * What happens when the user leaves the room by choice (dock, `x` shortcut, save prompt): the visit is released and the page goes to
 * the operator's survey and/or redirect URL (`session.welcome.features.survey/redirect`), or back to the landing page.
 *
 *  - none active: `navigate('/')` at once (single page navigation, nothing to wait for);
 *  - redirect only: wait for the exit, then the redirect;
 *  - survey only: wait for the exit, then the survey in this window;
 *  - both: the survey opens in a new tab at the click (a pop-up opened later, after the exit, would not be allowed) and this window
 *    follows the redirect once the exit is done.
 *
 * The exit (recording saved, `room.leave` written, connections and tracks released) always finishes BEFORE the page is left: a full
 * navigation would kill it half way. The wait is capped (`EXIT_WAIT_MAX_MS`), and if the user went somewhere else meanwhile the
 * redirect is dropped. The URLs are the operator's: only `http(s)` without credentials; nothing is appended to them (no room id, no
 * key) and `#clavis` is never involved. Kick, ban, room closed and time limit end screens belong to `EndState` and do not come here.
 *
 * Embedding (P5-T27): when the room is embedded, the host page decides what a redirect means; the facade registers a hook with
 * `setLeaveRedirectHook` and gets the URL of a REDIRECT instead of the window being navigated (a survey is not handed over).
 */
import { useSyncExternalStore } from 'react';

import { roomStore } from '../store/roomStore';
import { navigate } from './navigation';
import { whenRoomExited } from './services';

/** The longest the page waits for the exit (a recording is finalised in at most 15 s). */
export const EXIT_WAIT_MAX_MS = 20_000;
const URL_MAX_CHARS = 2048;

/** `http(s)` URL without credentials, as the browser parses it; `null` for anything else (empty, other scheme, too long, control characters, spaces). */
export function safeLeaveUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '' || raw.length > URL_MAX_CHARS) return null;
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\x00-\x1f\x7f-\x9f\s]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.href;
}

export interface LeaveLinks {
  survey: string | null;
  redirect: string | null;
}

interface LinkFeature {
  active: boolean;
  url?: string | undefined;
}

/** The usable links of the server features: active AND a safe URL (an active entry with a bad URL counts as absent). */
export function leaveLinksOf(features: { survey?: LinkFeature; redirect?: LinkFeature } | null | undefined): LeaveLinks {
  const pick = (f: LinkFeature | undefined): string | null => (f !== undefined && f.active ? safeLeaveUrl(f.url) : null);
  return { survey: pick(features?.survey), redirect: pick(features?.redirect) };
}

/** Where the leave goes. `landing` = the SPA landing page; `isRedirect` tells a redirect from a survey. */
export type LeaveTarget = { kind: 'landing' } | { kind: 'url'; url: string; isRedirect: boolean; surveyTab: string | null };

export function leaveTargetOf(links: LeaveLinks): LeaveTarget {
  if (links.redirect !== null) return { kind: 'url', url: links.redirect, isRedirect: true, surveyTab: links.survey };
  if (links.survey !== null) return { kind: 'url', url: links.survey, isRedirect: false, surveyTab: null };
  return { kind: 'landing' };
}

/** Ports of the leave, replaced in tests. */
export interface LeaveEnv {
  /** Resolves when the visit has been released. */
  exited(): Promise<void>;
  /** Full navigation of this window. */
  assign(url: string): void;
  /** New tab, no opener. Best effort (a blocker may refuse it). */
  openTab(url: string): void;
  /** Pathname + search of the page now. */
  location(): string;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const browserEnv: LeaveEnv = {
  exited: () => whenRoomExited(),
  assign: (url) => {
    window.location.assign(url);
  },
  openTab: (url) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
  location: () => window.location.pathname + window.location.search,
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/** Returns true when it took the redirect (the host page of an embed acts on it), false to navigate this window. */
export type LeaveRedirectHook = (url: string) => boolean;

let redirectHook: LeaveRedirectHook | null = null;

/** The embed facade registers how a redirect is handed to the host page; `null` removes it. Returns the previous hook. */
export function setLeaveRedirectHook(hook: LeaveRedirectHook | null): LeaveRedirectHook | null {
  const previous = redirectHook;
  redirectHook = hook;
  return previous;
}

let inFlight: Promise<void> | null = null;

// "Leaving": true while the page waits for the exit before a full navigation (survey / redirect). The room page shows a waiting
// screen meanwhile, so the user is not left looking at a live room that is already being torn down.
let leaving = false;
const leavingListeners = new Set<() => void>();
function setLeaving(next: boolean): void {
  if (leaving === next) return;
  leaving = next;
  for (const l of [...leavingListeners]) l();
}
const subscribeLeaving = (l: () => void): (() => void) => {
  leavingListeners.add(l);
  return () => {
    leavingListeners.delete(l);
  };
};

/** True while the exit before a survey / redirect is running. */
export function isLeaving(): boolean {
  return leaving;
}

export function useLeaving(): boolean {
  return useSyncExternalStore(subscribeLeaving, isLeaving, () => false);
}

/**
 * Call right after `services.room.leave()` (the exit has started). Idempotent while one is running (the dock button and the
 * `onLeft` callback both come here). Never rejects.
 */
export function completeLeave(env: LeaveEnv = browserEnv): Promise<void> {
  if (inFlight !== null) return inFlight;
  const target = leaveTargetOf(leaveLinksOf(roomStore.getState().serverInfo?.features));
  if (target.kind === 'landing') {
    navigate('/');
    return Promise.resolve();
  }
  const where = env.location();
  if (target.surveyTab !== null) env.openTab(target.surveyTab);
  setLeaving(true);
  const run = (async () => {
    let timer: unknown = null;
    const cap = new Promise<void>((resolve) => {
      timer = env.setTimeout(resolve, EXIT_WAIT_MAX_MS);
    });
    await Promise.race([env.exited().catch(() => undefined), cap]);
    env.clearTimeout(timer);
    // the user went elsewhere while the exit ran (back button, another link): their navigation wins
    if (env.location() !== where) return;
    if (target.isRedirect && redirectHook?.(target.url) === true) {
      navigate('/');
      return;
    }
    env.assign(target.url);
  })()
    .catch(() => undefined)
    .finally(() => {
      inFlight = null;
      setLeaving(false);
    });
  inFlight = run;
  return run;
}

/**
 * Route table and History API navigation. No third-party router: the route list must match the Go `web` package
 * (`appRoutes` + `/join/{roomId}` in backend/internal/web/spa.go); the server answers a 404 with the same shell for
 * everything else, and `matchRoute` renders NotFound for it.
 *
 * `navigate` only accepts same-origin paths (no open redirect) and never talks to the server; a `#clavis` fragment in
 * the target stays in the address bar and is not sent anywhere.
 */
import { useSyncExternalStore } from 'react';

import { isValidRoomId } from './joinParams';

/** Exact routes served with the shell by the server (spa.go `appRoutes`). */
export const APP_ROUTES = [
  '/', '/newcall', '/join', '/login', '/logged', '/activeRooms', '/customizeRoom', '/icetest', '/privacy', '/about', '/widget', '/maker',
] as const;
export type AppRoutePath = (typeof APP_ROUTES)[number];

export type Route =
  | { name: 'landing' }
  | { name: 'newcall' }
  | { name: 'join'; roomId: string | null }
  | { name: 'login' }
  | { name: 'logged' }
  | { name: 'privacy' }
  | { name: 'about' }
  | { name: 'icetest' }
  | { name: 'widget' } // P5-T27: the support widget page (iframe view and popup)
  | { name: 'activeRooms' } // P5-T30
  | { name: 'customizeRoom' } // P5-T30
  | { name: 'maker' } // P5-T28: embed snippet maker
  /** Server-served routes whose page belongs to a later task. */
  | { name: 'pending'; path: AppRoutePath }
  | { name: 'notFound' };

/** Mirrors `cleanPath` of spa.go: no NUL, backslash, empty, `.`/`..` or hidden segment. */
function cleanPath(p: string): boolean {
  if (p === '' || !p.startsWith('/') || p.includes('\0') || p.includes('\\')) return false;
  if (p === '/') return true;
  return p
    .slice(1)
    .replace(/\/$/, '')
    .split('/')
    .every((s) => s !== '' && !s.startsWith('.'));
}

export function matchRoute(rawPathname: string): Route {
  let path: string;
  try {
    path = decodeURIComponent(rawPathname);
  } catch {
    return { name: 'notFound' };
  }
  if (!cleanPath(path)) return { name: 'notFound' };
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  switch (path) {
    case '/':
      return { name: 'landing' };
    case '/newcall':
      return { name: 'newcall' };
    case '/join':
      return { name: 'join', roomId: null };
    case '/login':
      return { name: 'login' };
    case '/logged':
      return { name: 'logged' };
    case '/privacy':
      return { name: 'privacy' };
    case '/about':
      return { name: 'about' };
    case '/icetest':
      return { name: 'icetest' };
    case '/widget':
      return { name: 'widget' }; // P5-T27
    case '/activeRooms':
      return { name: 'activeRooms' }; // P5-T30
    case '/customizeRoom':
      return { name: 'customizeRoom' }; // P5-T30
    case '/maker':
      return { name: 'maker' }; // P5-T28
  }
  if (path.startsWith('/join/')) {
    const id = path.slice('/join/'.length);
    return isValidRoomId(id) ? { name: 'join', roomId: id } : { name: 'notFound' };
  }
  return { name: 'notFound' };
}

/** `/x`, `/x?y#z`: same origin by construction. Rejects `//host`, `/\host`, schemes and control characters. */
export function isInternalPath(to: string): boolean {
  if (!/^\/(?![/\\])/.test(to) || to.includes('\\')) return false;
  for (let i = 0; i < to.length; i++) {
    const c = to.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  return true;
}

export interface NavigateOptions {
  replace?: boolean;
  state?: Record<string, unknown>;
}

/** Read from `history.state` by the destination (e.g. `{aedesSkipWait: true}` for the room creator). */
export const SKIP_WAIT_STATE = 'aedesSkipWait';

let snapshot = '';
const listeners = new Set<() => void>();

function readLocation(): string {
  return window.location.pathname + window.location.search;
}

/** Re-reads the location after an external change (popstate, tests). */
export function syncLocation(): void {
  const next = readLocation();
  if (next === snapshot) return;
  snapshot = next;
  for (const l of [...listeners]) l();
}

export function navigate(to: string, options: NavigateOptions = {}): boolean {
  if (!isInternalPath(to)) return false;
  const state = options.state ?? null;
  if (options.replace === true) window.history.replaceState(state, '', to);
  else window.history.pushState(state, '', to);
  snapshot = '';
  syncLocation();
  window.scrollTo(0, 0);
  return true;
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    snapshot = readLocation();
    window.addEventListener('popstate', syncLocation);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('popstate', syncLocation);
  };
}

/** `pathname + search`, refreshed on navigation only: `history.replaceState` from `stripTokenFromUrl` does not re-render. */
export function useLocationKey(): string {
  return useSyncExternalStore(subscribe, () => snapshot || (snapshot = readLocation()), () => '/');
}

export function useRoute(): Route {
  const key = useLocationKey();
  const q = key.indexOf('?');
  return matchRoute(q < 0 ? key : key.slice(0, q));
}

// @ts-check
/**
 * Request routing of `yarn dev`: which paths belong to the Go backend and which to the SPA.
 * Single source for the dev server and its tests. Sources:
 *  - docs/architecture/04-REST-API-AND-INTEGRATIONS.yaml: every top-level path (tags `pages`, `auth`, `integrations`, ...);
 *  - docs/architecture/02-SIGNALING-PROTOCOL.md section 2.3: reserved first path segments (`protocol.ReservedRoomIDs`).
 *
 * Rules (first match wins), applied by `classify`:
 *  1. any method other than GET/HEAD -> backend (POST /login, POST /isRoomActive, POST /slack, ...);
 *  2. BACKEND_PREFIXES / BACKEND_EXACT -> backend (REST, WebSocket, health, integrations, OIDC, 302 redirects);
 *     `/join` without a query is backend (302 /), `/join?room=...` is a page;
 *  3. a file of the esbuild output or public/ -> served locally (decided by the dev server, not here);
 *  4. ASSET_PREFIXES or a path with a file extension -> local 404 (never the SPA shell, never the backend);
 *  5. SPA_PAGES / `/join/<roomId>` -> SPA shell;
 *  6. anything else (e.g. the `/{roomId}` shortcut that 302s to `/join/{roomId}`, unknown paths) -> backend, which
 *     answers with the redirect or a real 404.
 * Matching is case-insensitive, like the reserved-segment list.
 */

/** First path segments owned by the backend, matched as `/seg` or `/seg/...`. */
export const BACKEND_PREFIXES = [
  '/api', // REST /api/v1/*
  '/ws', // signaling WebSocket
  '/brand',
  '/buttons',
  '/themes',
  '/stats',
  '/slack',
  '/mattermost', // includes /mattermost/join/{roomToken}
  '/healthz',
  '/readyz',
  '/metrics',
  '/isRoomActive',
  '/isWidgetRoomActive',
  '/createRoomToken',
  '/oidcPresenterToken',
  '/oidcIdentity',
  '/hostIdentity',
  '/auth', // /auth/callback (OIDC redirect URI)
  '/logout', // clears the cookie, 302 /
  '/robots.txt',
  '/sitemap.xml',
];

/**
 * Paths owned by the backend only when they match exactly (`/join/<roomId>` is a SPA page).
 * `/join` is special: [04] `pageJoin` serves the SPA shell when a query is present (`/join?room=...`, the MiroTalk
 * direct-join link) and answers `302 /` when there is none, so only the query-less form belongs to the backend.
 */
export const BACKEND_EXACT = ['/join'];

/** Application pages: the SPA shell (GET). `/login` is a page for GET and the backend for POST (rule 1). */
export const SPA_PAGES = ['/', '/newcall', '/logged', '/privacy', '/about', '/activeRooms', '/customizeRoom', '/widget', '/maker', '/icetest', '/login'];

/** Static asset directories (reserved segments): a miss is a 404, not a page. */
export const ASSET_PREFIXES = ['/assets', '/static', '/fonts', '/images', '/lang', '/sounds', '/vbg', '/embed'];

/** @param {string} pathname @param {string} prefix */
const under = (pathname, prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`);

/**
 * Methods are classified before the filesystem lookup; `classifyMiss` is used again after a static miss.
 * @param {string} method
 * @param {string} pathname decoded pathname
 * @param {string} [search] raw query string including the leading `?` (or empty)
 * @returns {'backend' | 'static-or-page'}
 */
export function classifyRequest(method, pathname, search = '') {
  if (method !== 'GET' && method !== 'HEAD') return 'backend';
  const p = pathname.toLowerCase();
  if (p === '/join' && search.length > 1) return 'static-or-page'; // /join?room=... is a page
  if (BACKEND_EXACT.some((e) => p === e.toLowerCase())) return 'backend';
  if (BACKEND_PREFIXES.some((prefix) => under(p, prefix.toLowerCase()))) return 'backend';
  return 'static-or-page';
}

/**
 * After a static-file miss.
 * @param {string} pathname decoded pathname
 * @param {string} [search] raw query string including the leading `?` (or empty)
 * @returns {'not-found' | 'spa' | 'backend'}
 */
export function classifyMiss(pathname, search = '') {
  const p = pathname.toLowerCase();
  if (p === '/join' && search.length > 1) return 'spa';
  if (ASSET_PREFIXES.some((prefix) => under(p, prefix)) || /\.[a-z0-9]+$/.test(p)) return 'not-found';
  if (SPA_PAGES.some((page) => p === page.toLowerCase()) || /^\/join\/[^/]+\/?$/.test(p)) return 'spa';
  return 'backend';
}

/** Paths a WebSocket upgrade may use. */
export const WS_PATHS = ['/ws'];

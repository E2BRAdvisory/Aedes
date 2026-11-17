// @ts-check
/**
 * Development server for `yarn dev`: static files (esbuild output, then public/), SPA shell for page routes,
 * and a reverse proxy (HTTP + WebSocket upgrade) towards the Go backend. Routing rules: `devRoutes.mjs`.
 * When the backend is down the browser gets a clear error page instead of a blank screen.
 *
 * Origin handling: the backend enforces an exact allow-list on `Origin` (02 section 1.2, 01 section 4.5) and the
 * dev page lives on another origin (`http://127.0.0.1:5173`), so the proxy rewrites `Origin` (and the origin part
 * of `Referer`, when present) to the backend origin, on plain HTTP requests and on WebSocket upgrades alike.
 * `Host` is rewritten too. Requests without an `Origin` header are forwarded without one.
 *
 * Known limit: with `auth.oidc.required` the backend redirects unauthenticated browsers away from protected pages
 * (`/`, `/newcall`, `/activeRooms`, `/customizeRoom`, [04] `OidcLoginRedirect`). Here those pages are served locally
 * (SPA shell), so that redirect cannot be reproduced under `yarn dev`; test OIDC against the built binary.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import { classifyMiss, classifyRequest, WS_PATHS } from './devRoutes.mjs';

const MIME = /** @type {Record<string, string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
});

/** @param {string} s */
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Self-contained error page. It uses system colours only (no raw colour values) because it is not part of the app.
 * @param {{ host: string, port: number }} backend
 * @param {string} detail
 */
export function backendDownPage(backend, detail) {
  const address = escapeHtml(`${backend.host}:${backend.port}`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="refresh" content="3" />
<meta name="color-scheme" content="dark light" />
<title>Aedes dev: backend not reachable</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1rem; }
  code, pre { font-family: ui-monospace, monospace; }
  pre { border: 1px solid CanvasText; padding: 0.75rem 1rem; overflow-x: auto; }
</style>
</head>
<body>
<main>
<h1>Backend not reachable</h1>
<p>The dev server could not reach the Aedes Go backend at <code>${address}</code> (${escapeHtml(detail)}).</p>
<p>Start it in another terminal, then this page reloads by itself:</p>
<pre>go -C backend run ./cmd/server --config &lt;config.yaml&gt; --listen ${address}</pre>
<p>Use <code>AEDES_DEV_BACKEND=host:port</code> to point the proxy elsewhere.</p>
</main>
</body>
</html>
`;
}

/**
 * @param {{ host: string, port: number }} backend
 * @param {number} [timeoutMs]
 * @returns {Promise<string | null>} null when reachable, otherwise the failure reason
 */
export function probeBackend(backend, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: backend.host, port: backend.port });
    const done = (/** @type {string | null} */ result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done('timeout'));
    socket.once('connect', () => done(null));
    socket.once('error', (err) => done(/** @type {NodeJS.ErrnoException} */ (err).code ?? err.message));
  });
}

/** Resolve `pathname` inside `dir`; null when it escapes the directory. @param {string} dir @param {string} pathname */
function safeJoin(dir, pathname) {
  const target = path.resolve(dir, `.${pathname}`);
  const root = path.resolve(dir);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}

/**
 * Rewrite the headers that identify the browser origin.
 * @param {string} backendOrigin e.g. `http://127.0.0.1:3000`
 * @param {string} name @param {string} value
 * @returns {string}
 */
export function rewriteOriginHeader(backendOrigin, name, value) {
  const lower = name.toLowerCase();
  if (lower === 'origin') return backendOrigin;
  if (lower === 'referer') {
    try {
      const url = new URL(value);
      return `${backendOrigin}${url.pathname}${url.search}`;
    } catch {
      return backendOrigin;
    }
  }
  return value;
}

/** @param {string[]} rawHeaders @param {string} host @param {string} backendOrigin @returns {string[]} */
function upstreamHeaderLines(rawHeaders, host, backendOrigin) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i] ?? '';
    const value = rawHeaders[i + 1] ?? '';
    out.push(name.toLowerCase() === 'host' ? `Host: ${host}` : `${name}: ${rewriteOriginHeader(backendOrigin, name, value)}`);
  }
  return out;
}

/**
 * @param {object} options
 * @param {string[]} options.staticDirs        looked up in order
 * @param {{ host: string, port: number }} options.backend
 * @param {() => Promise<string>} options.renderIndex
 * @param {boolean} [options.checkBackend]     serve the error page for documents while the backend is down
 * @returns {http.Server}
 */
export function createDevServer({ staticDirs, backend, renderIndex, checkBackend = true }) {
  const backendHostHeader = `${backend.host}:${backend.port}`;
  const backendOrigin = `http://${backendHostHeader}`;

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  function proxy(req, res) {
    /** @type {http.OutgoingHttpHeaders} */
    const headers = { ...req.headers, host: backendHostHeader };
    for (const name of ['origin', 'referer']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = rewriteOriginHeader(backendOrigin, name, value);
    }
    const upstream = http.request({ host: backend.host, port: backend.port, method: req.method, path: req.url, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    // Client gone before the response finished (tab closed, fetch aborted): do not leave the upstream request running.
    res.once('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.on('error', (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(backendDownPage(backend, /** @type {NodeJS.ErrnoException} */ (err).code ?? err.message));
    });
    req.pipe(upstream);
  }

  /** @param {http.ServerResponse} res @param {string} file @param {string} method */
  function sendFile(res, file, method) {
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    if (method === 'HEAD') res.end();
    else createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let pathname;
      let search = '';
      try {
        const parsed = new URL(req.url ?? '/', 'http://localhost');
        pathname = decodeURIComponent(parsed.pathname);
        search = parsed.search;
      } catch {
        res.writeHead(400).end('bad request');
        return;
      }
      if (pathname.includes('\0')) {
        res.writeHead(400).end('bad request');
        return;
      }

      const method = req.method ?? 'GET';
      if (classifyRequest(method, pathname, search) === 'backend') {
        proxy(req, res);
        return;
      }

      if (pathname !== '/' && !pathname.endsWith('/')) {
        for (const dir of staticDirs) {
          const file = safeJoin(dir, pathname);
          if (file === null) continue;
          const info = await stat(file).catch(() => null);
          if (info?.isFile()) {
            sendFile(res, file, method);
            return;
          }
        }
      }

      const miss = classifyMiss(pathname, search);
      if (miss === 'not-found') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
        return;
      }
      if (miss === 'backend') {
        // e.g. the /{roomId} shortcut: the server answers with the 302 to /join/{roomId} or a real 404
        proxy(req, res);
        return;
      }

      if (checkBackend) {
        const failure = await probeBackend(backend);
        if (failure !== null) {
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(method === 'HEAD' ? undefined : backendDownPage(backend, failure));
          return;
        }
      }
      res.writeHead(200, { 'content-type': MIME['.html'] ?? 'text/html', 'cache-control': 'no-store' });
      res.end(method === 'HEAD' ? undefined : await renderIndex());
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(err instanceof Error ? err.message : 'internal error');
    });
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      // malformed target: falls through to the destroy below
    }
    if (!WS_PATHS.includes(pathname)) {
      socket.destroy();
      return;
    }
    const upstream = net.connect({ host: backend.host, port: backend.port });
    upstream.once('error', () => {
      // Connection refused before the tunnel existed: answer, then close (the loop below is not armed yet).
      socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    });
    upstream.once('connect', () => {
      upstream.removeAllListeners('error');
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${upstreamHeaderLines(req.rawHeaders, backendHostHeader, backendOrigin).join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
      // Upgraded sockets are half-open capable (allowHalfOpen): a FIN from either side must tear down both.
      for (const side of ['end', 'error', 'close']) {
        socket.once(side, () => upstream.destroy());
        upstream.once(side, () => socket.destroy());
      }
    });
    socket.once('error', () => upstream.destroy());
  });

  return server;
}

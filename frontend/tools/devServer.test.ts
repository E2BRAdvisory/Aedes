// @vitest-environment node
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { backendDownPage, createDevServer } from './devServer.mjs';

function listen(server: http.Server | net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: http.Server | net.Server): Promise<void> {
  return new Promise((resolve) => {
    if ('closeAllConnections' in server) server.closeAllConnections();
    server.close(() => {
      resolve();
    });
  });
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  const port = await listen(probe);
  await close(probe);
  return port;
}

async function get(port: number, urlPath: string, headers: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { headers, redirect: 'manual' });
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: await res.text() };
}

let scratch: string;
let backend: http.Server;
let backendPort: number;
const upgradeLog: string[] = [];
let hangClosedByClient = false;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'aedes-dev-test-'));
  await mkdir(path.join(scratch, 'out/assets'), { recursive: true });
  await mkdir(path.join(scratch, 'public'), { recursive: true });
  await writeFile(path.join(scratch, 'out/assets/app.js'), 'console.log("app")');
  await writeFile(path.join(scratch, 'public/tokens.css'), ':root{}');

  backend = http.createServer((req, res) => {
    if (req.url === '/api/hang') {
      // never answers: the dev proxy must drop this upstream request when the browser goes away
      res.on('close', () => {
        hangClosedByClient = !res.writableFinished;
      });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/plain',
      'x-seen-host': req.headers.host ?? '',
      'x-seen-origin': req.headers.origin ?? 'none',
      'x-seen-referer': req.headers.referer ?? 'none',
    });
    res.end(`backend:${req.method ?? ""}:${req.url ?? ""}`);
  });
  backend.on('upgrade', (req, socket) => {
    upgradeLog.push(`${req.url ?? ''}|${req.headers.host ?? ''}|${req.headers.origin ?? 'none'}|${req.headers.referer ?? 'none'}`);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (chunk: Buffer) => socket.write(`echo:${chunk.toString()}`));
    socket.on('end', () => socket.end());
  });
  backendPort = await listen(backend);
});

afterAll(async () => {
  await close(backend);
  await rm(scratch, { recursive: true, force: true });
});

function makeServer(backendTarget: number, checkBackend = true) {
  return createDevServer({
    staticDirs: [path.join(scratch, 'out'), path.join(scratch, 'public')],
    backend: { host: '127.0.0.1', port: backendTarget },
    renderIndex: () => Promise.resolve('<!doctype html><div id="root"></div>'),
    checkBackend,
  });
}

describe('dev server with the backend up', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = makeServer(backendPort);
    port = await listen(server);
  });
  afterAll(async () => {
    await close(server);
  });

  it('serves esbuild output first, then public/', async () => {
    expect((await get(port, '/assets/app.js')).body).toBe('console.log("app")');
    const tokens = await get(port, '/tokens.css');
    expect(tokens.status).toBe(200);
    expect(tokens.type).toContain('text/css');
  });

  it('falls back to the SPA shell for application routes', async () => {
    for (const route of ['/', '/join/demo-room', '/newcall']) {
      const res = await get(port, route);
      expect(res.status).toBe(200);
      expect(res.body).toContain('id="root"');
    }
  });

  it('answers a missing asset with 404 instead of the SPA shell', async () => {
    expect((await get(port, '/assets/nope.js')).status).toBe(404);
  });

  it('refuses path traversal out of the static directories', async () => {
    await writeFile(path.join(scratch, 'secret.txt'), 'top-secret');
    // %2f is not a path separator for URL normalisation, but decodes to one: `/../secret.txt` escapes out/
    const res = await get(port, '/%2e%2e%2fsecret.txt');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('top-secret');
    expect((await get(port, '/%00')).status).toBe(400);
  });

  it('proxies /api and /brand to the backend with the backend Host header', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/ping?x=1`, { method: 'POST', body: 'payload' });
    expect(await res.text()).toBe('backend:POST:/api/v1/ping?x=1');
    expect(res.headers.get('x-seen-host')).toBe(`127.0.0.1:${backendPort}`);
    expect((await get(port, '/brand/logo.svg')).body).toBe('backend:GET:/brand/logo.svg');
  });

  it.each([
    ['GET', '/buttons'],
    ['GET', '/themes'],
    ['GET', '/stats'],
    ['POST', '/login'],
    ['GET', '/logout'],
    ['GET', '/auth/callback?code=x'],
    ['GET', '/join'], // no query: the server answers 302 /
    ['POST', '/isRoomActive'],
    ['GET', '/mattermost/join/tok'],
    ['GET', '/robots.txt'],
    ['GET', '/API/v1/stats'],
    ['POST', '/newcall'],
    ['GET', '/demo-room'], // /{roomId} shortcut: the server answers 302 /join/demo-room or a real 404
  ])('forwards %s %s to the backend', async (method, target) => {
    const res = await fetch(`http://127.0.0.1:${port}${target}`, { method, redirect: 'manual' });
    expect(await res.text()).toBe(`backend:${method}:${target}`);
  });

  it.each(['/', '/login', '/join/demo-room', '/join?room=abc&name=x', '/newcall', '/activeRooms', '/icetest'])('keeps the page route %s on the SPA shell', async (route) => {
    const res = await get(port, route);
    expect(res.status).toBe(200);
    expect(res.body).toContain('id="root"');
  });

  it('rewrites Origin and Referer to the backend origin on proxied HTTP requests', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/session/connect-token`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:5173', referer: 'http://127.0.0.1:5173/join/demo?x=1' },
    });
    expect(res.headers.get('x-seen-origin')).toBe(`http://127.0.0.1:${backendPort}`);
    expect(res.headers.get('x-seen-referer')).toBe(`http://127.0.0.1:${backendPort}/join/demo?x=1`);
  });

  it('does not invent an Origin when the browser sent none', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/stats`);
    expect(res.headers.get('x-seen-origin')).toBe('none');
  });

  it('aborts the upstream request when the client disconnects', async () => {
    hangClosedByClient = false;
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/api/hang`, { signal: controller.signal }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await pending;
    await expect.poll(() => hangClosedByClient, { timeout: 3000 }).toBe(true);
  });

  it('tunnels WebSocket upgrades on /ws to the backend', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /ws?t=ticket HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: http://localhost:5173\r\nReferer: http://localhost:5173/join/x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString();
        if (data.includes('101') && !data.includes('echo:')) socket.write('ping');
        if (data.includes('echo:ping')) {
          socket.destroy();
          resolve(data);
        }
      });
      socket.on('error', reject);
    });
    expect(reply).toContain('HTTP/1.1 101');
    expect(upgradeLog).toContain(
      `/ws?t=ticket|127.0.0.1:${backendPort}|http://127.0.0.1:${backendPort}|http://127.0.0.1:${backendPort}/join/x`,
    );
  });

  it('drops upgrades for paths that are not proxied', async () => {
    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /other HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
      socket.on('close', () => {
        resolve(true);
      });
      socket.on('error', () => undefined);
    });
    expect(closed).toBe(true);
  });
});

describe('dev server without the backend', () => {
  let server: http.Server;
  let port: number;
  let deadPort: number;

  beforeAll(async () => {
    deadPort = await freePort();
    server = makeServer(deadPort);
    port = await listen(server);
  });
  afterAll(async () => {
    await close(server);
  });

  it('shows a clear error page for application routes (503) instead of the app', async () => {
    const res = await get(port, '/join/demo-room', { accept: 'text/html' });
    expect(res.status).toBe(503);
    expect(res.type).toContain('text/html');
    expect(res.body).toContain('Backend not reachable');
    expect(res.body).toContain(`127.0.0.1:${deadPort}`);
    expect(res.body).toContain('go -C backend run ./cmd/server');
    expect(res.body).not.toContain('id="root"');
  });

  it('answers proxied requests with 502 and the same error page', async () => {
    const res = await get(port, '/api/v1/stats');
    expect(res.status).toBe(502);
    expect(res.body).toContain('Backend not reachable');
  });

  it('still serves static assets, so UI work does not block on the backend', async () => {
    expect((await get(port, '/assets/app.js')).status).toBe(200);
  });

  it('closes a WebSocket upgrade with 502', async () => {
    const reply = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString();
      });
      socket.on('close', () => {
        resolve(data);
      });
    });
    expect(reply).toContain('502');
  });

  it('can skip the backend check (AEDES_DEV_SKIP_BACKEND_CHECK=1)', async () => {
    const skipping = makeServer(deadPort, false);
    const skipPort = await listen(skipping);
    try {
      expect((await get(skipPort, '/join/demo')).status).toBe(200);
    } finally {
      await close(skipping);
    }
  });
});

describe('backendDownPage', () => {
  it('escapes the backend address and the failure detail', () => {
    const html = backendDownPage({ host: '<script>', port: 1 }, '"><img onerror=x>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
  });
});

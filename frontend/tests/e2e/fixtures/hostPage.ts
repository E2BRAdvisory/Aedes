import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny web server that plays "the page that embeds the room" (another origin than the Aedes server: another port on
 * 127.0.0.1). Pages are registered by path; every request is recorded, so a test can tell whether a URL was ever fetched.
 */
export interface HostPageServer {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** Registers (or replaces) the HTML served at `path`. */
  page(path: string, html: string): void;
  /** Paths requested so far, in order. */
  requested(): string[];
  close(): Promise<void>;
}

export async function startHostPages(): Promise<HostPageServer> {
  const pages = new Map<string, string>();
  const seen: string[] = [];
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    seen.push(url.pathname);
    const html = pages.get(url.pathname);
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  };
  const server: Server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    page: (path, html) => {
      pages.set(path, html);
    },
    requested: () => [...seen],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

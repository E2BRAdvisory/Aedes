import type { BrowserContext, WebSocketRoute } from '@playwright/test';

/**
 * Network faults for one browser context, on the two things the app needs from the server: the signaling WebSocket and
 * the connect-token mint that precedes every (re)connection. Media between browsers (UDP) is not touched.
 *
 * `context.setOffline(true)` alone does NOT close a WebSocket that is already open (Chromium keeps it until the heartbeat
 * probe of the client times out, 20 to 30 s later), which is not what a lost network looks like on a real machine. `drop()`
 * adds the missing half: it closes the open signaling sockets, on both sides, and refuses new ones until `restore()`.
 */
export class NetworkControl {
  private live: { page: WebSocketRoute; server: WebSocketRoute }[] = [];
  private blocked = false;
  /** Number of signaling WebSockets the page has opened (a reconnection opens a new one). */
  opened = 0;
  /** Connect-token mints refused while the signaling was cut: the client IS retrying. */
  mintRefused = 0;

  private constructor(private readonly context: BrowserContext) {}

  /** Installs the routes: call before the first navigation of the context. */
  static async install(context: BrowserContext): Promise<NetworkControl> {
    const control = new NetworkControl(context);
    await context.routeWebSocket(/\/ws(\?|$)/, (ws) => {
      if (control.blocked) {
        void ws.close({ code: 1006, reason: 'e2e: network down' }).catch(() => undefined);
        return;
      }
      control.opened++;
      const server = ws.connectToServer();
      const pair = { page: ws, server };
      control.live.push(pair);
      // An onClose handler turns off Playwright's automatic forwarding of a close to the other side: do it here, unless kill()
      // already took the pair out of `live` (it closes both sides itself, with the codes it wants).
      const closed =
        (other: WebSocketRoute) =>
        (code: number | undefined, reason: string | undefined): void => {
          const wasLive = control.live.includes(pair);
          control.live = control.live.filter((p) => p !== pair);
          if (wasLive) void other.close({ ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) }).catch(() => undefined);
        };
      ws.onClose(closed(server));
      server.onClose(closed(ws));
    });
    await context.route('**/api/v1/session/connect-token', async (route) => {
      if (control.blocked) {
        control.mintRefused++;
        await route.abort('internetdisconnected');
      }
      else await route.continue();
    });
    return control;
  }

  /** Signaling sockets currently open between this page and the server. */
  get openSockets(): number {
    return this.live.length;
  }

  /** Closes every open signaling socket (the page sees a 1006 close) without touching the rest of the network. */
  async kill(): Promise<void> {
    const pairs = this.live;
    this.live = [];
    for (const { page, server } of pairs) {
      // 4013 is the code of a connection lost for the client's own reasons (02 section 1.8): the server keeps the session for the
      // grace. Closing with 1000/1001 would be a deliberate leave, and the proxy cannot reproduce a 1006 towards the server.
      await server.close({ code: 4013, reason: 'e2e: connection killed' }).catch(() => undefined);
      await page.close({ code: 1006, reason: 'e2e: connection killed' }).catch(() => undefined);
    }
  }

  /** A network that went away: the page is offline, the open signaling sockets are cut and new ones are refused. */
  async drop(): Promise<void> {
    this.blocked = true;
    await this.context.setOffline(true);
    await this.kill();
  }

  /** The network is back. */
  async restore(): Promise<void> {
    this.blocked = false;
    await this.context.setOffline(false);
  }

  /** Only the signaling path is cut (sockets closed, new ones and the token mint refused): the browser stays online. */
  async cutSignaling(): Promise<void> {
    this.blocked = true;
    await this.kill();
  }

  /**
   * The signaling path is back. The client sits in its backoff, which grows to 15 s while every mint is refused (a loaded host makes
   * the outage longer, so it grows more): without a nudge the time to the next attempt depends on that. A browser that gets its
   * network back also fires `online`, which makes the client reconnect at once, so the nudge is an offline/online pair.
   */
  async restoreSignaling(): Promise<void> {
    this.blocked = false;
    await this.context.setOffline(true);
    await this.context.setOffline(false);
  }
}

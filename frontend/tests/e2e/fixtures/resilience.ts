import type { Browser, Locator, TestInfo } from '@playwright/test';

import { NetworkControl } from './network';
import { expect, keepDockVisible, Participant, test as roomTest, videoWidthOf } from './room';
import { E2EServer, type ServerOptions } from './serverProcess';
import { installPeerConnectionTap } from './stats';

/**
 * Fixtures of the resilience specs (P6-T05): participants whose network can be cut (`NetworkControl`) and servers that
 * belong to one test (`E2EServer`: stopped, killed and restarted by the test).
 */

/** A participant with the network control of its context. */
export class Peer extends Participant {
  constructor(
    name: string,
    context: Participant['context'],
    page: Participant['page'],
    consoleLines: string[],
    readonly net: NetworkControl,
  ) {
    super(name, context, page, consoleLines);
  }

  /** Banner of Limen for a lost connection (`reconnecting` = network, `shutdown` = announced restart). */
  banner(kind?: 'reconnecting' | 'shutdown'): Locator {
    return this.page.locator(kind === undefined ? '.ae-limen__banner' : `.ae-limen__banner[data-kind="${kind}"]`);
  }

  /** Peer id of `other` as this page knows it (tile ids are `<peerId>:<role>`). */
  async peerIdOf(other: Participant): Promise<string> {
    const id = await this.tileOf(other).getAttribute('data-tile-id');
    if (id === null) throw new Error(`${this.name}: no tile for ${other.name}`);
    return id.slice(0, id.lastIndexOf(':'));
  }

  /** Opens the Tabularium drawer on the chat tab (More menu). Idempotent. */
  async openChat(): Promise<void> {
    if (await this.page.getByRole('textbox', { name: 'Message' }).isVisible()) return;
    await this.page.getByTestId('dock-more').click();
    await this.page.getByRole('menuitem', { name: 'Chat and files' }).click();
    await expect(this.page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  }

  async sendChat(text: string): Promise<void> {
    await this.openChat();
    await this.page.getByRole('textbox', { name: 'Message' }).fill(text);
    await this.page.getByRole('button', { name: 'Send', exact: true }).click();
  }

  /** The chat bubbles with exactly this text on THIS page (own and received). */
  chatMessages(text: string): Locator {
    return this.page.locator('.ae-chat__message', { hasText: text });
  }
}

export type StartServer = (options?: ServerOptions) => Promise<E2EServer>;
export type NewPeer = (name: string, server?: E2EServer) => Promise<Peer>;

interface Fixtures {
  /** A server of this test only (stopped at the end). */
  startServer: StartServer;
  /** A peer in its own context, on `server` (default: the shared server of the run). */
  newPeer: NewPeer;
}

async function attach(info: TestInfo, peers: readonly Peer[], servers: readonly E2EServer[]): Promise<void> {
  if (info.status === info.expectedStatus) return;
  for (const s of servers) await info.attach(`server-${String(s.port)}.log`, { body: s.tail(), contentType: 'text/plain' });
  for (const p of peers) {
    if (p.console.length > 0) await info.attach(`console-${p.name}.log`, { body: p.console.join('\n'), contentType: 'text/plain' });
  }
}

async function openPeer(browser: Browser, name: string, server: E2EServer | undefined, all: Peer[]): Promise<Peer> {
  const context = await browser.newContext(server === undefined ? {} : { baseURL: server.baseURL });
  await keepDockVisible(context);
  await installPeerConnectionTap(context);
  const net = await NetworkControl.install(context);
  const page = await context.newPage();
  const lines: string[] = [];
  page.on('console', (m) => lines.push(`[${name}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => lines.push(`[${name}] pageerror: ${e.message}`));
  const peer = new Peer(name, context, page, lines, net);
  all.push(peer);
  return peer;
}

export const test = roomTest.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  startServer: async ({}, use, info) => {
    const servers: E2EServer[] = [];
    await use(async (options) => {
      const server = await E2EServer.create(options);
      servers.push(server);
      return server;
    });
    // collected before the stop: the exit line is part of the story
    for (const s of servers) await s.stop('SIGTERM', 5_000);
    if (info.status !== info.expectedStatus) for (const s of servers) await info.attach(`server-${String(s.port)}.log`, { body: s.tail(), contentType: 'text/plain' });
  },
  newPeer: async ({ browser }, use, info) => {
    const all: Peer[] = [];
    await use((name, server) => openPeer(browser, name, server, all));
    await attach(info, all, []);
    for (const p of all) await p.context.close();
  },
});

export { expect, videoWidthOf };

/** Both pictures decode: each side sees the other with videoWidth > 0. */
export async function expectMediaBothWays(a: Participant, b: Participant, message = 'video decodes'): Promise<void> {
  for (const [viewer, other] of [
    [a, b],
    [b, a],
  ] as const) {
    await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name}: ${message} (${other.name})`, timeout: 30_000 }).toBeGreaterThan(0);
  }
}

/** Decoded video frames of every inbound video stream of the page (sum over its open pcs): grows while media flows. */
export function framesDecoded(page: Participant['page']): Promise<number> {
  return page.evaluate(async () => {
    let total = 0;
    for (const pc of window.__aedesTap?.pcs ?? []) {
      if (pc.connectionState === 'closed') continue;
      const stats = await pc.getStats();
      stats.forEach((report: { type: string; kind?: string; framesDecoded?: number }) => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') total += report.framesDecoded ?? 0;
      });
    }
    return total;
  });
}

/**
 * Keeps an outage going for `ms` (the duration IS the scenario: grace windows are time). It polls the clock instead of
 * sleeping, and checks `during` on every pass so that the assertions run inside the outage, not after it.
 */
export async function holdFor(ms: number, during?: () => Promise<void>): Promise<void> {
  const since = Date.now();
  await expect
    .poll(
      async () => {
        await during?.();
        return Date.now() - since;
      },
      { timeout: ms + 20_000, intervals: [500] },
    )
    .toBeGreaterThanOrEqual(ms);
}

/** Polls the clock until `deadline` (ms since epoch): lets an outage that started at a known instant last its nominal time. */
export async function holdUntil(deadline: number): Promise<void> {
  await expect.poll(() => Date.now(), { timeout: Math.max(0, deadline - Date.now()) + 20_000, intervals: [250] }).toBeGreaterThanOrEqual(deadline);
}

/**
 * Longest outage that can still be judged as a RESUME: the client resumes only while the last frame it received is younger than
 * the 30 s grace, and that frame can already be up to 15-20 s old when the network goes away. A host so loaded that the nominal
 * outage stretched past this makes a fresh session legitimate, so the test must say that, not fail on a misleading assertion.
 */
export const OUTAGE_CAP_MS = 15_000;

/** Throws an explicit error when the outage that started at `startedAt` already lasted longer than `OUTAGE_CAP_MS`. Call it just before restoring. */
export function assertOutageJudgeable(startedAt: number): void {
  const took = Date.now() - startedAt;
  if (took > OUTAGE_CAP_MS) {
    throw new Error(`environment overloaded: the outage lasted ${String(Math.round(took / 1000))} s (cap ${String(OUTAGE_CAP_MS / 1000)} s), too long to tell a resume from a fresh session; rerun on a less loaded host`);
  }
}

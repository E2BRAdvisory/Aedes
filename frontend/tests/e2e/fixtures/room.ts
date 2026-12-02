import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { expect, test as base, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';

import { serverLogPath } from './serverPaths.mjs';
import { installPeerConnectionTap } from './stats';

/** Alphabet of the room slug generator of the app (no look-alike characters). */
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function block(): string {
  let out = '';
  for (const b of randomBytes(4)) out += SLUG_ALPHABET.charAt(b % SLUG_ALPHABET.length);
  return out;
}

/** A room name that no other test uses: `e2e-<4>-<4>-<4>` (valid per `RoomIDPattern`). Test isolation = one room per test. */
export function uniqueRoomSlug(): string {
  return `e2e-${block()}-${block()}-${block()}`;
}

/** Lines of the server log kept in the attachment of a failing test. */
const SERVER_LOG_TAIL_LINES = 400;

/** The E2E server log (see `server.mjs`), last lines; empty when the log is not there (reused external server). */
async function serverLogTail(port: number): Promise<string> {
  try {
    const text = await readFile(serverLogPath(port), 'utf8');
    return text.split('\n').slice(-SERVER_LOG_TAIL_LINES).join('\n');
  } catch {
    return '';
  }
}

/** One participant: an isolated browser context (own storage, as a second person on another machine) with one page. */
export class Participant {
  constructor(
    readonly name: string,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly console: string[],
  ) {}

  /**
   * Opens `/join/<slug>`, fills the display name, presses "Join room" and waits for the room page (the dock is there).
   * The prejoin must show the fake microphone and camera as on: if `getUserMedia` does not resolve (for example the audio
   * service of Chromium cannot start in a sandboxed macOS session) the test stops here with a message that says so.
   */
  async join(slug: string): Promise<void> {
    await this.page.goto(`/join/${slug}`);
    await expect(
      this.page.locator('.pj__state'),
      'fake microphone/camera not available on this host: getUserMedia did not resolve (run on Linux or in the Playwright Docker image)',
    ).toHaveText('Microphone on · Camera on', { timeout: 10_000 });
    await this.page.getByLabel('Your name').fill(this.name);
    await this.page.getByRole('button', { name: 'Join room' }).click();
    await expect(this.dockLeave).toBeVisible();
  }

  get dockMic(): Locator {
    return this.page.getByTestId('dock-mic');
  }

  get dockScreen(): Locator {
    return this.page.getByTestId('dock-screen');
  }

  /** Any "(screen)" tile of the grid as seen on THIS page, own or remote (tile ids end with `:screen`). */
  get screenTiles(): Locator {
    return this.page.locator('[data-tile-id$=":screen"]');
  }

  get dockLeave(): Locator {
    return this.page.getByTestId('dock-leave');
  }

  /** The Limen ICE chip. */
  get ice(): Locator {
    return this.page.locator('.ae-ice');
  }

  /** The tile of this participant as seen on THIS page (own tile: "<name> (you)"). */
  ownTile(): Locator {
    return this.page.getByRole('group', { name: `${this.name} (you)`, exact: true });
  }

  /** The camera tile of another participant as seen on THIS page. */
  tileOf(other: Participant): Locator {
    return this.page.getByRole('group', { name: other.name, exact: true });
  }
}

/** Decoded size of the picture of a tile: `videoWidth` is 0 until a frame has been decoded. */
export function videoWidthOf(tile: Locator): Promise<number> {
  return tile.locator('video').evaluate((v) => (v as HTMLVideoElement).videoWidth);
}

interface Fixtures {
  /** A room name used by this test only. */
  roomSlug: string;
  /** Alice (first in, host) and Bob, both joined to `roomSlug`, each in an isolated context. */
  pair: { alice: Participant; bob: Participant };
  /** Creates participants (one isolated context each); they are closed at the end of the test. */
  newParticipant: (name: string) => Promise<Participant>;
}

/**
 * Instrumenta hides the dock after 4 s without pointer movement and a hidden dock takes no clicks: on a loaded CI host a test that
 * waits that long before pressing a button fails with "<html> intercepts pointer events". The setting "keep buttons visible"
 * (localStorage of the app) switches the hiding off for the whole context; the user setting is not what the E2E specs test.
 */
export async function keepDockVisible(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (localStorage.getItem('aedes:settings:v1') === null) localStorage.setItem('aedes:settings:v1', JSON.stringify({ version: 1, settings: { keepButtonsVisible: true } }));
  });
}

async function open(browser: Browser, name: string, all: Participant[]): Promise<Participant> {
  const context = await browser.newContext();
  await keepDockVisible(context);
  await installPeerConnectionTap(context);
  const page = await context.newPage();
  const messages: string[] = [];
  page.on('console', (m) => messages.push(`[${name}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => messages.push(`[${name}] pageerror: ${e.message}`));
  const p = new Participant(name, context, page, messages);
  all.push(p);
  return p;
}

async function attachOnFailure(info: TestInfo, all: readonly Participant[]): Promise<void> {
  if (info.status === info.expectedStatus) return;
  const port = Number(new URL(String(info.project.use.baseURL)).port);
  const log = await serverLogTail(port);
  if (log !== '') await info.attach('server.log', { body: log, contentType: 'text/plain' });
  for (const p of all) {
    if (p.console.length > 0) await info.attach(`console-${p.name}.log`, { body: p.console.join('\n'), contentType: 'text/plain' });
  }
}

export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  roomSlug: async ({}, use) => {
    await use(uniqueRoomSlug());
  },
  pair: async ({ roomSlug, newParticipant }, use) => {
    const alice = await newParticipant('Alice');
    const bob = await newParticipant('Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    await use({ alice, bob });
  },
  newParticipant: async ({ browser }, use, info) => {
    const all: Participant[] = [];
    await use((name) => open(browser, name, all));
    // runs before the contexts close: a failing test keeps the server log and the browser consoles
    await attachOnFailure(info, all);
    for (const p of all) await p.context.close();
  },
});

export { expect };

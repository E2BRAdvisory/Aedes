import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

import { startAedes, type AedesInstance } from './aedes';
import { startFakeOpenAI, type FakeOpenAI } from './fakeOpenAI';
import { Participant, test as roomTest } from './room';
import { installPeerConnectionTap } from './stats';
import { tapWire, type Wire } from './wire';

/**
 * Fixtures of the feature specs (P6-T06) on top of the room fixtures: a server of their own (`aedes`), participants against
 * that server (`participantAt`), and the wire tap of a participant.
 */
interface FeatureFixtures {
  /** Starts an extra Aedes server with the given top-level YAML blocks; stopped at the end of the test (its log is attached on failure). */
  aedes: (extraYaml: string, env?: Record<string, string>) => Promise<AedesInstance>;
  /** A participant (own isolated context) against `server`, with the pc tap installed. */
  participantAt: (server: AedesInstance, name: string) => Promise<Participant>;
  /** A temporary directory for big files written by the test, removed at the end of it. */
  scratchDir: string;
  /** A fake OpenAI-compatible provider on a random port, closed at the end of the test. */
  fakeAI: FakeOpenAI;
}

export const test = roomTest.extend<FeatureFixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  fakeAI: async ({}, use) => {
    const fake = await startFakeOpenAI();
    try {
      await use(fake);
    } finally {
      await fake.close();
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  scratchDir: async ({}, use) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aedes-e2e-scratch-'));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  aedes: async ({}, use, info) => {
    const started: AedesInstance[] = [];
    await use(async (extraYaml, env) => {
      const s = await startAedes(extraYaml, env);
      started.push(s);
      return s;
    });
    for (const s of started) {
      if (info.status !== info.expectedStatus) await info.attach(`server-${String(s.port)}.log`, { body: s.log().slice(-60_000), contentType: 'text/plain' });
      await s.stop();
    }
  },
  participantAt: async ({ browser }, use, info) => {
    const all: Participant[] = [];
    await use(async (server, name) => {
      const context = await browser.newContext({ baseURL: server.baseURL });
      await installPeerConnectionTap(context);
      const page = await context.newPage();
      const messages: string[] = [];
      page.on('console', (m) => messages.push(`[${name}] ${m.type()}: ${m.text()}`));
      page.on('pageerror', (e) => messages.push(`[${name}] pageerror: ${e.message}`));
      const p = new Participant(name, context, page, messages);
      all.push(p);
      return p;
    });
    for (const p of all) {
      if (info.status !== info.expectedStatus && p.console.length > 0) await info.attach(`console-${p.name}.log`, { body: p.console.join('\n'), contentType: 'text/plain' });
      await p.context.close();
    }
  },
});

export { expect, tapWire };
export type { Wire };

/** The text "Microphone on · Camera on" of the prejoin: the fake devices answered. */
async function prejoinReady(page: Page): Promise<void> {
  await expect(
    page.locator('.pj__state'),
    'fake microphone/camera not available on this host: getUserMedia did not resolve (run on Linux or in the Playwright Docker image)',
  ).toHaveText('Microphone on · Camera on', { timeout: 10_000 });
}

/**
 * Opens `/join/<slug>`, fills the name and presses "Join room", WITHOUT waiting for the room page: the caller asserts what comes
 * next (the room, the waiting screen, the password dialog, an end screen).
 */
export async function pressJoin(p: Participant, slug: string, hash = ''): Promise<void> {
  await p.page.goto(`/join/${slug}${hash}`);
  await prejoinReady(p.page);
  await p.page.getByLabel('Your name').fill(p.name);
  await p.page.getByRole('button', { name: 'Join room' }).click();
}

/** The dock fades out after 4 idle seconds and comes back with pointer movement: move the pointer over it before using it. */
export async function wakeDock(p: Participant): Promise<void> {
  const size = p.page.viewportSize() ?? { width: 1280, height: 720 };
  await p.page.mouse.move(size.width / 2, size.height - 24);
  await expect(p.page.getByTestId('dock-more')).toBeVisible();
}

/** Opens an entry of the More menu of the dock (menuitem or menuitemcheckbox). */
export async function openMore(p: Participant, name: string): Promise<void> {
  // the dock may fade out between the wake-up and the click on a loaded host (4 s without pointer movement): wake and click as one retried step
  // idempotent: a click that landed but whose menu is slow to appear must not be repeated (a second click would close it)
  const more = p.page.getByRole('button', { name: 'More', exact: true });
  await expect(async () => {
    await wakeDock(p);
    if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click({ timeout: 2_000 });
    await expect(more).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await p.page.getByRole('menuitem', { name, exact: true }).or(p.page.getByRole('menuitemcheckbox', { name, exact: true })).click();
}

/** Opens the Tabularium on a tab ("Chat" or "Files"); resolves with the drawer. */
export async function openTabularium(p: Participant, tab: 'Chat' | 'Files' | 'Participants' | 'Assistant'): Promise<Locator> {
  const drawer = p.page.getByRole('complementary', { name: 'Tabularium' });
  if (!(await drawer.isVisible())) await openMore(p, 'Chat and files');
  await expect(drawer).toBeVisible();
  await drawer.getByRole('tab', { name: tab, exact: true }).click();
  return drawer;
}

/**
 * Accessibility: axe on `scope` (a CSS selector; `null` = the whole page), once in the dark theme (default) and once in the light one.
 * Serious and critical violations fail the test, with the rule, the help text and the nodes. `label` names what is being scanned.
 */
export async function expectAccessible(page: Page, scope: string | null, label: string): Promise<void> {
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.dataset['theme'] = t;
    }, theme);
    // the theme switch animates colours: scan once every finite animation and transition of the page has finished (a spinner never does)
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity));
    const builder = new AxeBuilder({ page });
    const result = await (scope === null ? builder : builder.include(scope)).analyze();
    const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(' | ')})`), `axe, ${label}, ${theme} theme`).toEqual([]);
  }
}

/** The host locks the room with a password from the Moderation menu and checks that the server confirmed it. */
export async function lockRoom(host: Participant, password: string): Promise<void> {
  await host.page.getByRole('button', { name: 'Moderation', exact: true }).click();
  await host.page.getByRole('menuitem', { name: 'Lock room…' }).click();
  const dialog = host.page.getByRole('dialog', { name: 'Lock the room' });
  await dialog.getByLabel('Room password').fill(password);
  await dialog.getByRole('button', { name: 'Lock room', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // the lock shown by the dialog is the server's: reopening it offers "Remove lock"
  await host.page.getByRole('button', { name: 'Moderation', exact: true }).click();
  await host.page.getByRole('menuitem', { name: 'Room lock…' }).click();
  await expect(host.page.getByRole('dialog', { name: 'Room lock' }).getByRole('button', { name: 'Remove lock' })).toBeVisible();
  await host.page.keyboard.press('Escape');
  await expect(host.page.getByRole('dialog', { name: 'Room lock' })).toHaveCount(0);
}

/** Closes the dialog on top with its close button and waits for it to go. */
export async function closeDialog(p: Participant, name: string): Promise<void> {
  const dialog = p.page.getByRole('dialog', { name, exact: true });
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog).toHaveCount(0);
}

/**
 * The `ai:` block that points the gateway at `fake`: one server provider (`fake`) with the chat, translate and summarize
 * capabilities, broadcast allowed, BYOK enabled with the default SSRF guard (private networks refused), and rate limits wide
 * enough for a test that asks several questions in a row.
 */
export function aiYaml(fake: FakeOpenAI, options: { byokToFake?: boolean } = {}): string {
  // a second run of the same server with BYOK pointed at the fake: loopback allowed, plain http on its port, and only that address
  const byok = options.byokToFake === true
    ? `  byok:
    enabled: true
    deny_private_networks: false
    allow_http: true
    allowed_ports: [${String(fake.port)}]
    allowed_base_url_patterns: ["http://127.0.0.1:${String(fake.port)}/**"]
`
    : `  byok:
    enabled: true
`;
  return `ai:
  enabled: true
  default_provider: fake
${byok}  rate_limits:
    per_peer: {rate: 600, burst: 100, concurrent_streams: 4}
    per_room: {rate: 600, burst: 100, concurrent_streams: 8, max_output_tokens_per_hour: 1000000}
    per_ip: {rate: 600, burst: 100}
    test: {rate: 600, burst: 100}
  capabilities:
    chat: {enabled: true, allow_broadcast: true}
    translate: {enabled: true, provider: fake}
    summarize: {enabled: true, provider: fake, presenter_only: false, rate_per_10_minutes: 100}
  providers:
    - id: fake
      name: Fake LLM
      base_url: "${fake.baseURL}"
      default_model: fake-1
      models: [fake-1, fake-2]
      capabilities: [chat, translate, summarize, models]
`;
}

import type { Frame, FrameLocator, Page } from '@playwright/test';

import type { AedesInstance } from './fixtures/aedes';
import { expect, test } from './fixtures/features';
import { startHostPages, type HostPageServer } from './fixtures/hostPage';
import type { Participant } from './fixtures/room';

/**
 * Embed E2E (P6-T06): a page on another origin frames the room (`AedesIframeApi` of `/embed/iframe-api.js`, or a plain
 * iframe) and the redirect bridge works across the two origins:
 *  - the framing origin must be in `http.embed.origins`: another origin gets a blocked frame (`frame-ancestors`);
 *  - leaving a room that has a redirect URL posts `aedes:redirect` to the host page, which acknowledges it and takes the URL;
 *    the room then does NOT navigate itself;
 *  - without an acknowledgement (a plain iframe) or with one that does not match (wrong id), the room navigates its own frame
 *    to the redirect URL after the 500 ms wait;
 *  - the host side ignores a redirect message that comes from another window or origin.
 * Each test starts its own server (the embedding origin and the redirect URL are part of its configuration) and its own host
 * pages, both on random ports.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

const ALLOW = 'camera; microphone; display-capture; autoplay';

interface Setup {
  host: HostPageServer;
  server: AedesInstance;
  aedesOrigin: string;
  roomUrl: (slug: string, name: string) => string;
}

async function setup(aedes: (yaml: string) => Promise<AedesInstance>, hosts: HostPageServer[]): Promise<Setup> {
  const host = await startHostPages();
  hosts.push(host);
  const server = await aedes(`http:
  embed:
    origins: ["${host.origin}"]
redirect:
  enabled: true
  url: "${host.origin}/after"
`);
  host.page('/after', '<!doctype html><title>after</title><h1 id="after">After the meeting</h1>');
  return { host, server, aedesOrigin: server.baseURL, roomUrl: (slug, name) => `${server.baseURL}/join/${slug}?name=${encodeURIComponent(name)}` };
}

/** Presses "Join room" inside the frame and waits for the room (the dock is there). */
async function joinInFrame(frame: FrameLocator): Promise<void> {
  await expect(frame.locator('.pj__state')).toHaveText('Microphone on · Camera on', { timeout: 15_000 });
  await frame.getByRole('button', { name: 'Join room' }).click();
  await expect(frame.getByTestId('dock-leave')).toBeVisible();
}

/** The one child frame of the host page. */
function roomFrame(page: Page): Frame {
  const frame = page.frames().find((f) => f !== page.mainFrame());
  if (frame === undefined) throw new Error('the host page has no frame');
  return frame;
}

test.describe('embed', () => {
  const hosts: HostPageServer[] = [];
  test.afterEach(async () => {
    for (const h of hosts.splice(0)) await h.close();
  });

  test('AedesIframeApi: the room runs in the frame; leaving hands the redirect to the host page, which acknowledges it, and the room does not navigate', async ({ aedes, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const s = await setup(aedes, hosts);
    s.host.page(
      '/embed',
      `<!doctype html><title>host</title><body>
<script src="${s.aedesOrigin}/embed/iframe-api.js"></script>
<script>
window.__redirects = [];
window.__api = new window.AedesIframeApi(${JSON.stringify(s.aedesOrigin)}, { room: ${JSON.stringify(roomSlug)}, name: 'Embedded', height: 640, onRedirect: (u) => { window.__redirects.push(u); } });
</script>`,
    );
    const bob: Participant = await participantAt(s.server, 'Bob');
    const embedder = await participantAt(s.server, 'Embedder');
    {
      const page = embedder.page;
      await page.goto(`${s.host.origin}/embed`);
      const frame = page.frameLocator('iframe');
      await joinInFrame(frame);
      await bob.join(roomSlug);
      await expect(bob.page.getByRole('group', { name: 'Embedded', exact: true })).toBeVisible();

      await frame.getByTestId('dock-leave').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __redirects: string[] }).__redirects), { message: 'the host page got the redirect URL' }).toEqual([`${s.host.origin}/after`]);
      await expect(bob.page.getByRole('group', { name: 'Embedded', exact: true })).toHaveCount(0);
      // acknowledged: the app goes back to its own landing page (a navigation by itself would have gone straight to the redirect URL)
      await expect.poll(() => new URL(roomFrame(page).url()).pathname, { message: 'the frame is on the landing page of the app' }).toBe('/');
      expect(roomFrame(page).url().startsWith(s.aedesOrigin)).toBe(true);
      // a room that ignored the ack would still navigate when its 500 ms wait ends: let that moment pass (pacing by the clock, not a sleep) before reading
      const landedAt = Date.now();
      await expect.poll(() => Date.now() - landedAt, { message: 'past the 500 ms fallback of the bridge', timeout: 5_000 }).toBeGreaterThanOrEqual(900);
      expect(roomFrame(page).url().startsWith(s.aedesOrigin), 'the frame stayed on the Aedes origin').toBe(true);
      expect(s.host.requested(), 'the redirect URL was never fetched by the frame').not.toContain('/after');
    }
  });

  for (const mode of ['none', 'wrong'] as const) {
    test(`a plain iframe whose host ${mode === 'none' ? 'never answers' : 'acknowledges with the wrong id'}: the room navigates its own frame to the redirect URL`, async ({ aedes, participantAt, roomSlug }) => {
      test.setTimeout(90_000);
      const s = await setup(aedes, hosts);
      s.host.page(
        '/embed',
        `<!doctype html><title>host</title><body>
<iframe id="room" src="${s.roomUrl(roomSlug, 'Plain')}" allow="${ALLOW}" style="width:1100px;height:640px;border:0"></iframe>
<script>
window.__seen = [];
window.addEventListener('message', (e) => {
  const d = e.data;
  if (e.origin !== ${JSON.stringify(s.aedesOrigin)} || e.source !== document.getElementById('room').contentWindow || !d || d.type !== 'aedes:redirect') return;
  window.__seen.push({ url: d.url, id: d.id });
  if (${JSON.stringify(mode)} === 'wrong') e.source.postMessage({ type: 'aedes:redirect-ack', id: 'not-' + d.id }, e.origin);
});
</script>`,
      );
      const embedder = await participantAt(s.server, 'Embedder');
      await embedder.page.goto(`${s.host.origin}/embed`);
      await joinInFrame(embedder.page.frameLocator('iframe'));

      await embedder.page.frameLocator('iframe').getByTestId('dock-leave').click();
      // the room asked the host first (and said which URL), then gave up waiting and went there itself
      await expect.poll(() => embedder.page.evaluate(() => (window as unknown as { __seen: { url: string }[] }).__seen.map((m) => m.url)), { message: 'the host saw the request' }).toEqual([`${s.host.origin}/after`]);
      await expect.poll(() => roomFrame(embedder.page).url(), { message: 'the frame went to the redirect URL', timeout: 15_000 }).toBe(`${s.host.origin}/after`);
      await expect(embedder.page.frameLocator('iframe').locator('#after')).toHaveText('After the meeting');
    });
  }

  test('the host side ignores a redirect request from another window or origin', async ({ aedes, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const s = await setup(aedes, hosts);
    const evil = await startHostPages();
    hosts.push(evil);
    evil.page(
      '/',
      `<!doctype html><title>evil</title><body>
<script>
parent.postMessage({ type: 'aedes:redirect', url: 'http://evil.example/phish', id: 'abc123' }, '*');
document.body.dataset.sent = '1';
</script>`,
    );
    s.host.page(
      '/embed',
      `<!doctype html><title>host</title><body>
<script src="${s.aedesOrigin}/embed/iframe-api.js"></script>
<script>
window.__redirects = [];
window.__api = new window.AedesIframeApi(${JSON.stringify(s.aedesOrigin)}, { room: ${JSON.stringify(roomSlug)}, name: 'Embedded', height: 400, onRedirect: (u) => { window.__redirects.push(u); } });
const other = document.createElement('iframe');
other.id = 'other';
other.src = ${JSON.stringify(evil.origin)} + '/';
document.body.appendChild(other);
</script>`,
    );
    const embedder = await participantAt(s.server, 'Embedder');
    await embedder.page.goto(`${s.host.origin}/embed`);
    const other = (): Frame => {
      const f = embedder.page.frames().find((fr) => fr.url().startsWith(evil.origin));
      if (f === undefined) throw new Error('the other frame is not there');
      return f;
    };
    await expect.poll(() => other().evaluate(() => document.body.dataset['sent'] ?? ''), { message: 'the other frame sent its message' }).toBe('1');
    // messages of one window arrive in order: once this one comes back, the one of the other frame has been delivered and handled
    await embedder.page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const onMessage = (e: MessageEvent): void => {
            if (e.data !== 'flush') return;
            window.removeEventListener('message', onMessage);
            resolve();
          };
          window.addEventListener('message', onMessage);
          window.postMessage('flush', '*');
        }),
    );
    expect(await embedder.page.evaluate(() => (window as unknown as { __redirects: string[] }).__redirects), 'a foreign window cannot make the host redirect').toEqual([]);
    expect(embedder.page.url()).toBe(`${s.host.origin}/embed`);
  });

  test('a page on an origin that is not in http.embed.origins gets a blocked frame', async ({ aedes, participantAt, roomSlug }) => {
    const s = await setup(aedes, hosts);
    const stranger = await startHostPages();
    hosts.push(stranger);
    stranger.page('/embed', `<!doctype html><title>stranger</title><body><iframe src="${s.roomUrl(roomSlug, 'Nope')}" allow="${ALLOW}" style="width:800px;height:500px"></iframe>`);
    const visitor = await participantAt(s.server, 'Visitor');
    await visitor.page.goto(`${stranger.origin}/embed`);
    await expect.poll(() => visitor.page.frames().map((f) => f.url()), { message: 'the frame ends on the browser error page' }).toContain('chrome-error://chromewebdata/');
    expect(visitor.page.frames().some((f) => f.url().startsWith(s.aedesOrigin))).toBe(false);
  });

  test('an iframe without camera and microphone delegation: the room says so and still works for listening and chat', async ({ aedes, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const s = await setup(aedes, hosts);
    s.host.page('/embed', `<!doctype html><title>host</title><body><iframe src="${s.roomUrl(roomSlug, 'Quiet')}" style="width:1100px;height:640px;border:0"></iframe>`);
    const embedder = await participantAt(s.server, 'Embedder');
    await embedder.page.goto(`${s.host.origin}/embed`);
    const frame = embedder.page.frameLocator('iframe');
    await frame.getByRole('button', { name: 'Join room' }).click();
    await expect(frame.getByTestId('dock-leave')).toBeVisible();
    await expect(frame.getByText('The page that embeds this room blocks the camera and the microphone. You can still listen and chat.')).toBeVisible();
  });
});

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { Locator, Page } from '@playwright/test';

import { expect, openMore, openTabularium, pressJoin, tapWire, test, type Wire } from './fixtures/features';
import type { Participant } from './fixtures/room';
import { serverLogPath } from './fixtures/serverPaths.mjs';
import { peerConnections } from './fixtures/stats';
import { closeCollabChannels, installDataChannelSpy, installSpeechStub, say, tapRequests } from './fixtures/wire';

/**
 * #clavis E2E (P6-T06). The room key lives in the URL fragment and in the browser only. With two participants on the same key and
 * a third on another one, through the real server:
 *  - the fingerprints shown by the Limen are equal for the same key and different for another one;
 *  - the key is not in the address bar after the join, in any WebSocket frame either way, in any HTTP request of any page
 *    (URL, headers, body), nor in the server log;
 *  - what the server relays is sealed: the whiteboard object is an `{enc, iv, ct, kid}` wrapper (no geometry), the chat body
 *    too, with no plaintext in any frame; the participant on the same key reads it, the one on another key sees "Different key";
 *  - a control room without a key shows the same frames in plaintext, so the absence above is not a blind spot of the tap.
 * The server-side record of the relayed payloads is the wire itself: the browser's frames are exactly what the server received,
 * and the frames it sent back are what it relayed (no hook in the server binary is needed). Live captions need the speech
 * recognition of the browser, which headless Chromium does not have: they are not covered here.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

/** A chat text that appears nowhere else: unique per call, so a log line of another test cannot be mistaken for it. */
const secretChat = (): string => `rosebud-${randomBytes(6).toString('hex')}-plaintext`;

/** The key as it could be written on the wire: base64url, standard base64, hex. */
function keyForms(key: string): string[] {
  const bytes = Buffer.from(key, 'base64url');
  return [key, bytes.toString('base64'), bytes.toString('hex')];
}

function newKey(): string {
  return randomBytes(32).toString('base64url'); // 43 canonical base64url characters, the form the app accepts
}

interface Peer {
  p: Participant;
  wire: Wire;
  requests: { all(): string };
}

async function enter(newParticipant: (name: string) => Promise<Participant>, name: string, slug: string, hash: string): Promise<Peer> {
  const p = await newParticipant(name);
  await installDataChannelSpy(p.context);
  await installSpeechStub(p.context);
  const wire = tapWire(p.page);
  const requests = tapRequests(p.page);
  await pressJoin(p, slug, hash);
  await expect(p.dockLeave).toBeVisible();
  return { p, wire, requests };
}

function fingerprint(p: Participant): Locator {
  return p.page.locator('.ae-clavis__digits');
}

function board(p: Participant): Locator {
  return p.page.getByRole('region', { name: 'Whiteboard', exact: true });
}

async function drawRectangle(p: Participant): Promise<void> {
  await board(p).getByRole('button', { name: 'Rectangle', exact: true }).click();
  const box = await p.page.locator('canvas.upper-canvas').boundingBox();
  if (box === null) throw new Error('no whiteboard canvas');
  await p.page.mouse.move(box.x + 120, box.y + 120);
  await p.page.mouse.down();
  await p.page.mouse.move(box.x + 260, box.y + 200, { steps: 8 });
  await p.page.mouse.up();
}

async function ink(page: Page): Promise<number> {
  return await page.locator('canvas.lower-canvas').evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d');
    if (ctx === null) return -1;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) n++;
    return n;
  });
}

/** Sends a chat message through the server relay: the collab DataChannels of the sender are closed first (the engine falls back to `chat.relay`). */
async function chatThroughRelay(sender: Participant, text: string): Promise<void> {
  expect(await closeCollabChannels(sender.page), 'the sender had collab channels to close').toBeGreaterThan(0);
  const drawer = await openTabularium(sender, 'Chat');
  await drawer.getByRole('textbox', { name: /^Message/ }).fill(text);
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
}

test.describe('#clavis', () => {
  test('same key: equal fingerprints, sealed relay frames, nothing of the key or the plaintext on the wire or in the server log', async ({ roomSlug, newParticipant }) => {
    test.setTimeout(120_000);
    const key = newKey();
    const SECRET_CHAT = secretChat();
    const alice = await enter(newParticipant, 'Alice', roomSlug, `#clavis=${key}`);
    const bob = await enter(newParticipant, 'Bob', roomSlug, `#clavis=${key}`);
    const both = [alice, bob];

    // the fingerprint: four hex groups, equal for the same key; the key is gone from the address bar
    for (const { p } of both) await expect(fingerprint(p)).toHaveText(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    await expect(fingerprint(bob.p)).toHaveText(await fingerprint(alice.p).innerText());
    for (const { p } of both) {
      await expect(p.page.locator('.ae-clavis__state')).toHaveText('Relay encrypted');
      expect(p.page.url(), `${p.name}: the key stays out of the address bar`).not.toContain('clavis');
    }
    await expect(alice.p.page.locator('.ae-clavis__banner')).toHaveCount(0);

    // the whiteboard: Alice draws; the server relays a sealed object; Bob (same key) draws it
    await openMore(alice.p, 'Whiteboard');
    for (const { p } of both) await expect(board(p)).toBeVisible();
    await drawRectangle(alice.p);
    await expect.poll(() => alice.wire.of('sent', 'wb.object.upsert').length, { message: 'Alice sent the object' }).toBe(1);
    const sentObject = (JSON.parse(alice.wire.of('sent', 'wb.object.upsert')[0]?.raw ?? '{}') as { payload: { object: Record<string, unknown> } }).payload.object;
    expect(Object.keys(sentObject).sort(), 'the object is a sealed wrapper').toEqual(['ct', 'enc', 'iv', 'kid']);
    expect(sentObject['enc']).toBe('A256GCM');
    await expect.poll(() => ink(bob.p.page), { message: 'Bob (same key) draws the rectangle' }).toBeGreaterThan(0);
    expect(await ink(bob.p.page)).toBe(await ink(alice.p.page));

    // the chat through the relay: sealed on the wire, readable by the same key
    await chatThroughRelay(alice.p, SECRET_CHAT);
    await expect.poll(() => alice.wire.of('sent', 'chat.relay').length, { message: 'Alice sent the chat through the relay' }).toBe(1);
    const sentBody = (JSON.parse(alice.wire.of('sent', 'chat.relay')[0]?.raw ?? '{}') as { payload: { body: Record<string, unknown> } }).payload.body;
    expect(Object.keys(sentBody).sort(), 'the chat body is a sealed wrapper').toEqual(['ct', 'enc', 'iv', 'kid']);
    await expect(await openTabularium(bob.p, 'Chat')).toContainText(SECRET_CHAT);
    await expect(bob.p.page.locator('.ae-clavis__state')).toHaveText('Relay encrypted');

    // nothing of the key or of the plaintext on any wire, in any request, or in the server log
    for (const { p, wire, requests } of both) {
      for (const secret of keyForms(key)) {
        expect(wire.all(), `${p.name}: a frame carries the key`).not.toContain(secret);
        expect(requests.all(), `${p.name}: a request carries the key`).not.toContain(secret);
      }
      expect(wire.all(), `${p.name}: the chat plaintext is on the wire`).not.toContain(SECRET_CHAT);
      expect(wire.all(), `${p.name}: the whiteboard geometry is on the wire`).not.toMatch(/"(?:stroke|strokeWidth|rx|ry)":/);
    }
    const port = Number(new URL(String(test.info().project.use.baseURL)).port);
    const log = readFileSync(serverLogPath(port), 'utf8');
    for (const secret of [key, SECRET_CHAT]) expect(log, 'the server log carries the key or the plaintext').not.toContain(secret);
    expect(log).not.toContain('clavis=');
  });

  test('another key: different fingerprint, the others are warned, the media connections to it are closed and it reads nothing', async ({ roomSlug, newParticipant }) => {
    test.setTimeout(120_000);
    const key = newKey();
    const other = newKey();
    const SECRET_CHAT = secretChat();
    const alice = await enter(newParticipant, 'Alice', roomSlug, `#clavis=${key}`);
    const bob = await enter(newParticipant, 'Bob', roomSlug, `#clavis=${key}`);
    await openMore(alice.p, 'Whiteboard');
    await drawRectangle(alice.p);
    await expect.poll(() => ink(bob.p.page)).toBeGreaterThan(0);
    const carol = await enter(newParticipant, 'Carol', roomSlug, `#clavis=${other}`);

    // Carol joined after the drawing: the server sent her the stored board, and what it stored is sealed
    await expect.poll(() => carol.wire.of('received', 'wb.snapshot').length, { message: 'the stored board reached Carol' }).toBe(1);
    const snapshotRaw = carol.wire.of('received', 'wb.snapshot')[0]?.raw ?? '';
    expect(snapshotRaw, 'no geometry of the stored board in plaintext').not.toMatch(/"(?:stroke|strokeWidth|rx|ry|left|top)":/);
    expect(snapshotRaw, 'the stored objects are sealed wrappers').toContain('"enc":"A256GCM"');
    await expect(fingerprint(carol.p)).toHaveText(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    await expect(fingerprint(carol.p)).not.toHaveText(await fingerprint(alice.p).innerText());
    // the media of a participant on another key cannot be verified against the room key: both sides say so and drop those connections
    for (const { p } of [alice, bob, carol]) {
      await expect(p.page.locator('.ae-clavis').first()).toHaveAttribute('data-state', 'mismatch', { timeout: 45_000 });
      await expect(p.page.locator('.ae-clavis__banner')).toContainText('Possible interception');
    }
    await expect.poll(async () => (await peerConnections(alice.p.page)).length, { message: 'Alice keeps only the connection to Bob' }).toBe(1);
    await expect.poll(async () => (await peerConnections(carol.p.page)).length, { message: 'Carol keeps none' }).toBe(0);

    // what Alice drew and wrote reaches Carol sealed with a key she does not have: nothing to read
    await chatThroughRelay(alice.p, SECRET_CHAT);
    await expect(await openTabularium(bob.p, 'Chat')).toContainText(SECRET_CHAT);
    const carolDrawer = await openTabularium(carol.p, 'Chat');
    await expect.poll(() => carol.wire.of('received', 'chat.relay').length, { message: 'the sealed chat reached Carol through the server' }).toBe(1);
    await expect(carolDrawer.getByText(SECRET_CHAT)).toHaveCount(0);
    expect(carol.wire.all()).not.toContain(SECRET_CHAT);
    expect(await ink(carol.p.page), 'Carol draws nothing of the board').toBeLessThanOrEqual(0);
    for (const { p, wire, requests } of [alice, bob, carol]) {
      for (const secret of [...keyForms(key), ...keyForms(other)]) {
        expect(wire.all(), `${p.name}: a frame carries a key`).not.toContain(secret);
        expect(requests.all(), `${p.name}: a request carries a key`).not.toContain(secret);
      }
    }
  });

  test('control: the same chat and drawing in a room WITHOUT a key travel as plaintext (the tap does see the content)', async ({ roomSlug, newParticipant }) => {
    const SECRET_CHAT = secretChat();
    const alice = await enter(newParticipant, 'Alice', roomSlug, '');
    const bob = await enter(newParticipant, 'Bob', roomSlug, '');
    await expect(fingerprint(alice.p)).toHaveCount(0); // no key: no fingerprint chip

    await openMore(alice.p, 'Whiteboard');
    await expect(board(bob.p)).toBeVisible();
    await drawRectangle(alice.p);
    await expect.poll(() => alice.wire.of('sent', 'wb.object.upsert').length).toBe(1);
    expect(alice.wire.all()).toMatch(/"stroke":/);

    await chatThroughRelay(alice.p, SECRET_CHAT);
    await expect.poll(() => alice.wire.of('sent', 'chat.relay').length).toBe(1);
    expect(alice.wire.all()).toContain(SECRET_CHAT);
    await expect.poll(() => bob.wire.of('received', 'chat.relay').length, { message: 'the server relayed it to Bob' }).toBe(1);
    expect(bob.wire.all()).toContain(SECRET_CHAT); // as it came
    await expect(await openTabularium(bob.p, 'Chat')).toContainText(SECRET_CHAT);
  });

  for (const sealed of [true, false]) {
    test(`live captions ${sealed ? 'with' : 'without'} a key: the relayed caption is ${sealed ? 'a sealed wrapper, never plaintext' : 'plaintext (control)'}`, async ({ roomSlug, newParticipant }) => {
      test.setTimeout(120_000);
      const hash = sealed ? `#clavis=${newKey()}` : '';
      const SPOKEN = `zebra-${randomBytes(5).toString('hex')}-caption`;
      const alice = await enter(newParticipant, 'Alice', roomSlug, hash);
      const bob = await enter(newParticipant, 'Bob', roomSlug, hash);
      expect(await closeCollabChannels(alice.p.page), 'collab channels closed: the captions go through the server').toBeGreaterThan(0);
      await openMore(alice.p, 'Live captions');
      await alice.p.page.getByRole('dialog', { name: 'Live captions' }).getByRole('button', { name: 'Start captions' }).click();
      await expect.poll(() => alice.p.page.evaluate(() => window.__speechStarted === true), { message: 'the recogniser started' }).toBe(true);
      await say(alice.p.page, SPOKEN);
      await expect.poll(() => alice.wire.of('sent', 'caption.relay').length, { message: 'Alice sent the caption through the relay' }).toBeGreaterThan(0);
      const sent = JSON.parse(alice.wire.of('sent', 'caption.relay')[0]?.raw ?? '{}') as { payload: Record<string, unknown> };
      if (sealed) {
        const body = sent.payload['body'] as Record<string, unknown>;
        expect(Object.keys(body).sort(), 'the caption body is a sealed wrapper').toEqual(['ct', 'enc', 'iv', 'kid']);
        for (const { p, wire } of [alice, bob]) expect(wire.all(), `${p.name}: the caption plaintext is on the wire`).not.toContain(SPOKEN);
        const port = Number(new URL(String(test.info().project.use.baseURL)).port);
        expect(readFileSync(serverLogPath(port), 'utf8')).not.toContain(SPOKEN);
      } else {
        expect(alice.wire.all(), 'control: without a key the caption travels in plaintext').toContain(SPOKEN);
      }
    });
  }

  test('a key that is not 32 canonical base64url bytes is ignored: the room works, without encryption, and says so', async ({ roomSlug, newParticipant }) => {
    const alice = await enter(newParticipant, 'Alice', roomSlug, '#clavis=not-a-valid-key');
    await expect(alice.p.page.getByText('The key in this link is not valid: this room is not end-to-end encrypted.')).toBeVisible();
    await expect(fingerprint(alice.p)).toHaveCount(0);
    expect(alice.p.page.url()).not.toContain('clavis');
    expect(alice.wire.all()).not.toContain('not-a-valid-key');
    expect(alice.requests.all()).not.toContain('not-a-valid-key');
  });
});

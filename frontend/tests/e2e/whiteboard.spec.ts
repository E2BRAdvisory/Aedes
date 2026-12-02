import type { Page } from '@playwright/test';

import { expect, openMore, tapWire, test, type Wire } from './fixtures/features';
import type { Participant } from './fixtures/room';

/**
 * Whiteboard E2E (P6-T06): the host opens the board (it opens for everybody) and draws with the mouse on the real canvas; a
 * participant who joins later receives ONE snapshot (`wb.snapshot`, one part) and no replay of the individual objects, sees
 * the same picture, and keeps receiving the live objects afterwards. A locked board is read-only for the others and sends nothing.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

/** Pixels of the board that differ from its background (the top-left pixel): 0 for an empty board. */
function ink(page: Page): Promise<number> {
  return page.locator('canvas.lower-canvas').evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d');
    if (ctx === null) return -1;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const r = data[0] ?? 0;
    const g = data[1] ?? 0;
    const b = data[2] ?? 0;
    const a = data[3] ?? 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] !== r || data[i + 1] !== g || data[i + 2] !== b || data[i + 3] !== a) n++;
    return n;
  });
}

/** Objects of Bob that the page received (the server echoes an author's own objects back, so count by author). */
function fromBob(wire: Wire): number {
  return wire.of('received', 'wb.object.upsert').filter((f) => f.raw.includes('"authorName":"Bob"')).length;
}

function board(p: Participant) {
  return p.page.getByRole('region', { name: 'Whiteboard', exact: true });
}

/** Drags the mouse over the canvas of `p` from (x1,y1) to (x2,y2), in canvas coordinates. */
async function drag(p: Participant, [x1, y1]: [number, number], [x2, y2]: [number, number]): Promise<void> {
  const box = await p.page.locator('canvas.upper-canvas').boundingBox();
  if (box === null) throw new Error('the whiteboard canvas is not on the page');
  await p.page.mouse.move(box.x + x1, box.y + y1);
  await p.page.mouse.down();
  await p.page.mouse.move(box.x + x2, box.y + y2, { steps: 8 });
  await p.page.mouse.up();
}

async function draw(p: Participant, tool: 'Rectangle' | 'Circle', from: [number, number], to: [number, number]): Promise<void> {
  await board(p).getByRole('button', { name: tool, exact: true }).click();
  await drag(p, from, to);
}

/** Two joined participants with the wire of each tapped from the start; the host has opened the board. */
async function hostWithBoard(roomSlug: string, newParticipant: (name: string) => Promise<Participant>): Promise<{ host: Participant; bob: Participant; hostWire: Wire; bobWire: Wire }> {
  const host = await newParticipant('Host');
  const bob = await newParticipant('Bob');
  const hostWire = tapWire(host.page);
  const bobWire = tapWire(bob.page);
  await host.join(roomSlug);
  await bob.join(roomSlug);
  await openMore(host, 'Whiteboard');
  await expect(board(host)).toBeVisible();
  await expect(board(bob)).toBeVisible(); // the board opens for everybody
  return { host, bob, hostWire, bobWire };
}

test.describe('whiteboard', () => {
  test('a late joiner gets exactly one snapshot, sees the same picture and then follows the live objects', async ({ roomSlug, newParticipant }) => {
    const { host, bob, hostWire, bobWire } = await hostWithBoard(roomSlug, newParticipant);
    const carol = await newParticipant('Carol');
    const carolWire = tapWire(carol.page);

    expect(await ink(host.page)).toBe(0);
    await draw(host, 'Rectangle', [100, 100], [220, 170]);
    await draw(host, 'Circle', [300, 200], [380, 280]);
    await expect.poll(() => hostWire.of('sent', 'wb.object.upsert').length, { message: 'the host sent both objects' }).toBe(2);
    await expect.poll(() => bobWire.of('received', 'wb.object.upsert').length, { message: 'Bob received both objects' }).toBe(2);
    await expect.poll(() => ink(bob.page), { message: 'Bob draws the objects' }).toBeGreaterThan(0);
    const drawn = await ink(host.page);
    expect(drawn).toBeGreaterThan(0);
    expect(await ink(bob.page)).toBe(drawn);

    await carol.join(roomSlug);
    await expect(board(carol)).toBeVisible();
    await expect.poll(() => ink(carol.page), { message: 'Carol draws the snapshot' }).toBe(drawn);
    expect(carolWire.of('received', 'wb.snapshot'), 'one snapshot for the late joiner').toHaveLength(1);
    const snapshot = JSON.parse(carolWire.of('received', 'wb.snapshot')[0]?.raw ?? '{}') as { payload?: { part?: number; parts?: number } };
    expect(snapshot.payload).toMatchObject({ part: 1, parts: 1 });
    expect(carolWire.of('received', 'wb.object.upsert'), 'no replay of the old objects next to the snapshot').toHaveLength(0);
    expect(carolWire.of('sent', 'wb.snapshot.get'), 'the join snapshot is pushed, not requested').toHaveLength(0);

    // live objects after the snapshot reach the late joiner one by one, and no second snapshot is sent
    await draw(host, 'Rectangle', [500, 300], [600, 380]);
    await expect.poll(() => carolWire.of('received', 'wb.object.upsert').length, { message: 'Carol receives the live object' }).toBe(1);
    await expect.poll(() => ink(carol.page)).toBeGreaterThan(drawn);
    await expect.poll(() => ink(carol.page)).toBe(await ink(host.page));
    expect(carolWire.of('received', 'wb.snapshot')).toHaveLength(1);
  });

  test('clearing the board empties it for everybody, the late joiner then gets an empty board', async ({ roomSlug, newParticipant }) => {
    const { host, bob } = await hostWithBoard(roomSlug, newParticipant);
    await draw(host, 'Rectangle', [100, 100], [220, 170]);
    await expect.poll(() => ink(bob.page)).toBeGreaterThan(0);

    await board(host).getByRole('button', { name: 'Clear the board' }).click();
    await host.page.getByRole('alertdialog', { name: 'Clear the whiteboard?' }).getByRole('button', { name: 'Clear', exact: true }).click();
    await expect.poll(() => ink(host.page)).toBe(0);
    await expect.poll(() => ink(bob.page)).toBe(0);

    const carol = await newParticipant('Carol');
    await carol.join(roomSlug);
    await expect(board(carol)).toBeVisible();
    expect(await ink(carol.page)).toBe(0);
  });

  test('a locked board is read-only for the others: the same stroke that works unlocked sends nothing once locked', async ({ roomSlug, newParticipant }) => {
    const { host, bob, hostWire, bobWire } = await hostWithBoard(roomSlug, newParticipant);
    const rectangle = board(bob).getByRole('button', { name: 'Rectangle', exact: true });
    await rectangle.click();

    // positive control: unlocked, this very stroke (the tool is Rectangle) reaches the server and the host
    await drag(bob, [100, 100], [220, 170]);
    await expect.poll(() => bobWire.of('sent', 'wb.object.upsert').length, { message: 'Bob\'s stroke was sent while the board was open' }).toBe(1);
    await expect.poll(() => fromBob(hostWire)).toBe(1);
    await expect.poll(() => ink(host.page)).toBeGreaterThan(0);
    const unlockedInk = await ink(host.page);

    // locked: the toolbar of Bob is disabled and the same stroke on the canvas is not sent
    await board(host).getByRole('button', { name: 'Lock the board' }).click();
    await expect(board(bob)).toHaveAttribute('data-readonly', 'true');
    await expect(board(host)).toHaveAttribute('data-readonly', 'false');
    await expect(rectangle).toBeDisabled();
    await drag(bob, [300, 200], [420, 270]);
    // anchor: the host (presenter) draws while the board is locked; once Bob has received that object, anything Bob had sent before has been handled
    await draw(host, 'Circle', [500, 300], [580, 380]);
    await expect.poll(() => bobWire.of('received', 'wb.object.upsert').length, { message: 'Bob received the host\'s object' }).toBe(2);
    expect(bobWire.of('sent', 'wb.object.upsert'), 'Bob sent no object while the board was locked').toHaveLength(1);
    expect(fromBob(hostWire), 'the host received no object from Bob while locked').toBe(1);
    // a refusal of the server (`wb.locked`) would have gone back to Bob as a `session.error`: there was none, because the client sent nothing
    expect(bobWire.of('received', 'session.error'), 'the server had nothing to refuse').toHaveLength(0);
    // the host's board gained its circle (the locked board of Bob is drawn smaller, under the notice: pictures are not compared pixel by pixel here)
    expect(await ink(host.page)).toBeGreaterThan(unlockedInk);
    await expect.poll(() => ink(bob.page), { message: 'Bob still draws the board' }).toBeGreaterThan(0);

    // unlocked again: Bob's stroke goes through
    await board(host).getByRole('button', { name: 'Unlock the board' }).click();
    await expect(board(bob)).toHaveAttribute('data-readonly', 'false');
    await rectangle.click();
    await drag(bob, [300, 200], [420, 270]);
    await expect.poll(() => bobWire.of('sent', 'wb.object.upsert').length).toBe(2);
    await expect.poll(() => fromBob(hostWire)).toBe(2);
  });
});

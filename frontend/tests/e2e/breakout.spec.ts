import type { Page } from '@playwright/test';

import { closeDialog, expect, openMore, test } from './fixtures/features';
import { joinAll } from './fixtures/peers';
import { videoWidthOf, type Participant } from './fixtures/room';
import { failuresOf, peerConnections } from './fixtures/stats';

/**
 * Breakout E2E (P6-T06): three isolated browsers go through open, move, return and close of the breakout rooms WITHOUT a page
 * reload, and after every step the open RTCPeerConnections of each page are exactly the participants of its current room
 * (the tap of P6-T04 counts the pcs that are not closed: a leaked pc would stay in that count).
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

const STEP = 45_000;

/** Number of open (not closed) pcs of the page. */
async function openPcs(page: Page): Promise<number> {
  return (await peerConnections(page)).length;
}

async function expectOpenPcs(p: Participant, count: number): Promise<void> {
  await expect.poll(() => openPcs(p.page), { message: `${p.name}: open pcs`, timeout: STEP }).toBe(count);
  await expect
    .poll(async () => (await peerConnections(p.page)).map((pc) => pc.connectionState), { message: `${p.name}: pcs connected`, timeout: STEP })
    .toEqual(Array.from({ length: count }, () => 'connected'));
}

async function expectSees(viewer: Participant, other: Participant): Promise<void> {
  await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} decodes ${other.name}`, timeout: STEP }).toBeGreaterThan(0);
}

/** Marks the document: a reload or a navigation would lose it. */
async function markPage(p: Participant): Promise<void> {
  await p.page.evaluate(() => {
    (window as unknown as { __noReload?: number }).__noReload = 1;
  });
}

async function stillTheSamePage(p: Participant): Promise<void> {
  expect(await p.page.evaluate(() => (window as unknown as { __noReload?: number }).__noReload), `${p.name}: the page was reloaded`).toBe(1);
}

test('open, move, return and close breakout rooms without a reload and without leaked peer connections', async ({ roomSlug, newParticipant }) => {
  test.setTimeout(240_000);
  const [alice, bob, carol] = await joinAll(newParticipant, roomSlug, 3);
  if (alice === undefined || bob === undefined || carol === undefined) throw new Error('three participants expected');
  for (const p of [alice, bob, carol]) await markPage(p);
  for (const p of [alice, bob, carol]) await expectOpenPcs(p, 2);

  // --- open: Bob and Carol into "Room 1", Alice stays in the main room ---
  await openMore(alice, 'Breakout rooms');
  const manager = alice.page.getByRole('dialog', { name: 'Breakout rooms', exact: true });
  await manager.getByRole('combobox', { name: 'Room for P2' }).selectOption({ label: 'Room 1' });
  await manager.getByRole('combobox', { name: 'Room for P3' }).selectOption({ label: 'Room 1' });
  await manager.getByRole('button', { name: 'Open breakout rooms' }).click();
  await expect(manager.getByText('Rooms open: 2')).toBeVisible();

  await expect(bob.page.getByText('Breakout room: Room 1')).toBeVisible({ timeout: STEP });
  await expect(carol.page.getByText('Breakout room: Room 1')).toBeVisible({ timeout: STEP });
  await expectOpenPcs(alice, 0);
  await expectOpenPcs(bob, 1);
  await expectOpenPcs(carol, 1);
  await expectSees(bob, carol);
  await expectSees(carol, bob);
  await expect(bob.tileOf(alice)).toHaveCount(0);
  await expect(alice.tileOf(bob)).toHaveCount(0);

  // --- the host visits Room 1 and goes back to the main room ---
  await manager.getByRole('listitem').filter({ hasText: 'Room 1' }).getByRole('button', { name: 'Join', exact: true }).click();
  await expectOpenPcs(alice, 2);
  await expectOpenPcs(bob, 2);
  await expectOpenPcs(carol, 2);
  await expectSees(alice, bob);
  await expectSees(bob, alice);
  await alice.page.getByRole('button', { name: 'Return to main room' }).click(); // joining a room closed the panel; the banner has the way back
  await expectOpenPcs(alice, 0);
  await expectOpenPcs(bob, 1);
  await expectOpenPcs(carol, 1);
  await alice.page.getByRole('button', { name: 'Manage rooms' }).click();
  await expect(manager).toBeVisible();

  // --- the host moves Carol to Room 2: Bob is alone in Room 1, Carol alone in Room 2 ---
  await manager.getByRole('combobox', { name: 'Move P3 to' }).selectOption({ label: 'Room 2' });
  await expect(carol.page.getByText('Breakout room: Room 2')).toBeVisible({ timeout: STEP });
  await expectOpenPcs(bob, 0);
  await expectOpenPcs(carol, 0);

  // --- Bob returns by himself (the host allowed it) ---
  await bob.page.getByRole('button', { name: 'Return to main room' }).click();
  await expect(bob.page.getByText('Breakout room: Room 1')).toHaveCount(0, { timeout: STEP });
  await expectOpenPcs(alice, 1);
  await expectOpenPcs(bob, 1);
  await expectSees(alice, bob);
  await expectSees(bob, alice);
  await expectOpenPcs(carol, 0);

  // --- the host closes the breakout rooms: everybody is back in the main room, full mesh again ---
  await manager.getByRole('button', { name: 'Close breakout rooms' }).click();
  const confirm = alice.page.getByRole('alertdialog', { name: 'Close the breakout rooms?' });
  await expect(confirm.getByText('Everybody goes back to the main room.')).toBeVisible();
  await confirm.getByRole('button', { name: 'Close breakout rooms' }).click();
  for (const p of [alice, bob, carol]) await expectOpenPcs(p, 2);
  for (const [viewer, other] of [
    [alice, bob],
    [alice, carol],
    [bob, alice],
    [bob, carol],
    [carol, alice],
    [carol, bob],
  ] as const) {
    await expectSees(viewer, other);
  }
  await expect(carol.page.getByText('Breakout room: Room 2')).toHaveCount(0);
  for (const p of [alice, bob, carol]) {
    expect(await failuresOf(p.page), `${p.name} saw a failed pc`).toEqual([]);
    await stillTheSamePage(p);
  }
  await closeDialog(alice, 'Breakout rooms');
});

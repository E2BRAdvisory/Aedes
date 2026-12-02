import { closeDialog, expect, pressJoin, test } from './fixtures/features';
import { videoWidthOf } from './fixtures/room';

/**
 * Lobby E2E (P6-T06): the host turns the lobby on from the Limen, a newcomer waits on the waiting screen, and the host lets
 * one in and declines another. One room per test; the participants are isolated browser contexts through the real server.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

test.describe('lobby', () => {
  test('the host lets a waiting participant in: both see each other, the lobby counter goes back to zero', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);

    await host.page.getByRole('button', { name: 'Lobby', exact: true }).click();
    const panel = host.page.getByRole('dialog', { name: 'Lobby', exact: true });
    await panel.getByRole('switch', { name: 'Hold new participants in the lobby' }).click();
    await expect(panel.getByRole('switch', { name: 'Hold new participants in the lobby' })).toBeChecked();
    await expect(panel.getByText('New participants wait here until a presenter lets them in.')).toBeVisible();

    await pressJoin(guest, roomSlug);
    await expect(guest.page.getByRole('heading', { name: 'Waiting for the host' })).toBeVisible();
    await expect(guest.dockLeave).toHaveCount(0);
    await expect(host.tileOf(guest)).toHaveCount(0);

    await expect(panel.getByRole('button', { name: 'Let in Guest' })).toBeVisible();
    await panel.getByRole('button', { name: 'Let in Guest' }).click();

    await expect(guest.dockLeave).toBeVisible();
    await expect(guest.page.getByRole('heading', { name: 'Waiting for the host' })).toHaveCount(0);
    for (const [viewer, other] of [
      [host, guest],
      [guest, host],
    ] as const) {
      await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} decodes ${other.name}`, timeout: 45_000 }).toBeGreaterThan(0);
    }
    await expect(panel.getByText('Nobody is waiting.')).toBeVisible();
    await closeDialog(host, 'Lobby');
    await expect(host.page.getByRole('button', { name: 'Lobby', exact: true })).toBeVisible(); // no "N waiting" in the name any more
  });

  test('the host declines a waiting participant: the end screen says so and nobody enters', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    const other = await newParticipant('Other');
    await host.join(roomSlug);
    await host.page.getByRole('button', { name: 'Lobby', exact: true }).click();
    const panel = host.page.getByRole('dialog', { name: 'Lobby', exact: true });
    await panel.getByRole('switch', { name: 'Hold new participants in the lobby' }).click();
    await expect(panel.getByRole('switch', { name: 'Hold new participants in the lobby' })).toBeChecked();

    await pressJoin(guest, roomSlug);
    await pressJoin(other, roomSlug);
    await expect(panel.getByRole('button', { name: 'Let in Guest' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Let in Other' })).toBeVisible();

    await panel.getByRole('button', { name: 'Decline Guest' }).click();
    await expect(guest.page.getByRole('heading', { name: 'The host did not let you in' })).toBeVisible();
    await expect(guest.page.getByText('Your request to join was declined.')).toBeVisible();
    await expect(guest.dockLeave).toHaveCount(0);

    // the other waiter is not affected by the decline, and is let in afterwards
    await expect(other.page.getByRole('heading', { name: 'Waiting for the host' })).toBeVisible();
    await panel.getByRole('button', { name: 'Let in Other' }).click();
    await expect(other.dockLeave).toBeVisible();
    await expect(host.tileOf(other)).toBeVisible();
    await expect(host.tileOf(guest)).toHaveCount(0);
  });

  test('turning the lobby off lets everyone waiting in', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await host.page.getByRole('button', { name: 'Lobby', exact: true }).click();
    const panel = host.page.getByRole('dialog', { name: 'Lobby', exact: true });
    const toggle = panel.getByRole('switch', { name: 'Hold new participants in the lobby' });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await pressJoin(guest, roomSlug);
    await expect(guest.page.getByRole('heading', { name: 'Waiting for the host' })).toBeVisible();

    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(guest.dockLeave).toBeVisible();
    await expect(host.tileOf(guest)).toBeVisible();
  });
});

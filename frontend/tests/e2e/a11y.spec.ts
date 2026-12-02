import { closeDialog, expect, expectAccessible, lockRoom, openMore, pressJoin, test } from './fixtures/features';

/**
 * Accessibility E2E: axe (serious and critical violations, dark and light theme) on the main dialogs of the product, in a real browser
 * against the real server: the prejoin, the room password dialog, the lobby (the waiting screen and the host's panel), the settings
 * (every tab), the polls and the breakout manager. One room per test; the scan is scoped to the dialog on top (the rest of the page is
 * inert behind a modal), except for the pages themselves (prejoin, waiting screen).
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a scenario with two browsers
test.describe.configure({ timeout: 120_000 });

const DIALOG = '[role="dialog"]';

test.describe('accessibility of the dialogs', () => {
  test('prejoin', async ({ roomSlug, newParticipant }) => {
    const guest = await newParticipant('Guest');
    await guest.page.goto(`/join/${roomSlug}`);
    await expect(guest.page.locator('.pj__state'), 'fake devices answered').toHaveText('Microphone on · Camera on', { timeout: 10_000 });
    await expect(guest.page.getByRole('button', { name: 'Join room' })).toBeVisible();
    await expectAccessible(guest.page, null, 'prejoin');
  });

  test('room password dialog', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await lockRoom(host, 'correct horse battery');
    await pressJoin(guest, roomSlug);
    await expect(guest.page.getByRole('dialog', { name: 'This room is protected' })).toBeVisible();
    await expectAccessible(guest.page, DIALOG, 'password dialog');
  });

  test('lobby: the waiting screen and the host panel', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await host.page.getByRole('button', { name: 'Lobby', exact: true }).click();
    const panel = host.page.getByRole('dialog', { name: 'Lobby', exact: true });
    await panel.getByRole('switch', { name: 'Hold new participants in the lobby' }).click();
    await expect(panel.getByRole('switch', { name: 'Hold new participants in the lobby' })).toBeChecked();
    await expectAccessible(host.page, DIALOG, 'lobby panel, nobody waiting');

    await pressJoin(guest, roomSlug);
    await expect(guest.page.getByRole('heading', { name: 'Waiting for the host' })).toBeVisible();
    await expectAccessible(guest.page, null, 'waiting screen');
    await expect(panel.getByRole('button', { name: 'Let in Guest' })).toBeVisible();
    await expectAccessible(host.page, DIALOG, 'lobby panel, one waiting');
  });

  test('settings (every tab), polls and breakout rooms', async ({ roomSlug, newParticipant }) => {
    test.setTimeout(180_000);
    const host = await newParticipant('Host');
    await host.join(roomSlug);

    await openMore(host, 'Settings');
    const settings = host.page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(settings).toBeVisible();
    const tabs = settings.getByRole('tab');
    const count = await tabs.count();
    expect(count, 'the settings have their tabs').toBeGreaterThan(3);
    for (let i = 0; i < count; i++) {
      const tab = tabs.nth(i);
      const name = (await tab.textContent())?.trim() ?? String(i);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expectAccessible(host.page, DIALOG, `settings, tab "${name}"`);
    }
    await closeDialog(host, 'Settings');

    await openMore(host, 'Polls');
    const polls = host.page.getByRole('dialog', { name: 'Polls', exact: true });
    await expect(polls).toBeVisible();
    await expectAccessible(host.page, DIALOG, 'polls');
    await polls.getByRole('button', { name: 'New poll' }).click();
    await expect(polls.getByRole('textbox', { name: 'Question' })).toBeVisible();
    await expectAccessible(host.page, DIALOG, 'polls, new poll form');
    await closeDialog(host, 'Polls');

    await openMore(host, 'Breakout rooms');
    await expect(host.page.getByRole('dialog', { name: 'Breakout rooms', exact: true })).toBeVisible();
    await expectAccessible(host.page, DIALOG, 'breakout rooms');
  });
});

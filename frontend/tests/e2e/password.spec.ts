import type { Locator } from '@playwright/test';

import { expect, pressJoin, tapWire, test } from './fixtures/features';
import type { Participant } from './fixtures/room';

/**
 * Password E2E (P6-T06): the host locks the room with a password from the Moderation menu; a newcomer is asked for it, a wrong
 * one is refused, five wrong ones from one address block the attempts (`room.denied{locked}` with a retry time: the app's
 * "password_blocked" state), the right one lets them in. One room per test, so the attempt limiter (keyed by room and address)
 * is never shared between tests.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

const PASSWORD = 'correct horse battery';

async function lockRoom(host: Participant, password: string): Promise<void> {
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

function passwordDialog(p: Participant): Locator {
  return p.page.getByRole('dialog', { name: 'This room is protected' });
}

async function submitPassword(p: Participant, password: string): Promise<void> {
  const dialog = passwordDialog(p);
  await dialog.getByLabel('Room password').fill(password);
  await dialog.getByRole('button', { name: 'Join room' }).click();
}

test.describe('room password', () => {
  test('a newcomer is asked for the password, a wrong one is refused, the right one lets them in', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await lockRoom(host, PASSWORD);

    await pressJoin(guest, roomSlug);
    await expect(passwordDialog(guest)).toBeVisible();
    await expect(guest.dockLeave).toHaveCount(0);

    await submitPassword(guest, 'not the password');
    await expect(passwordDialog(guest).getByText('Wrong password. Try again.')).toBeVisible();
    await expect(guest.dockLeave).toHaveCount(0);
    await expect(host.tileOf(guest)).toHaveCount(0);

    await submitPassword(guest, PASSWORD);
    await expect(guest.dockLeave).toBeVisible();
    await expect(host.tileOf(guest)).toBeVisible();
    await expect(passwordDialog(guest)).toHaveCount(0);
  });

  test('five wrong passwords block the attempts: the dialog shows a countdown and the right password is not tried either', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await lockRoom(host, PASSWORD);

    const wire = tapWire(guest.page);
    await pressJoin(guest, roomSlug);
    const dialog = passwordDialog(guest);
    await expect(dialog).toBeVisible();
    // the first `room.denied` asked for the password; every wrong attempt is answered by another one before the next is typed
    await expect.poll(() => wire.of('received', 'room.denied').length).toBe(1);
    const attempts = 5; // 02 section 5.3.1: five wrong passwords per room and address within 15 minutes
    let lastAt = 0;
    for (let i = 1; i <= attempts; i++) {
      // `room.join` is paced by the connection (1 per second after a burst of 3): a person types slower than that, the loop must too
      await expect.poll(() => Date.now() - lastAt, { message: 'pace of room.join', timeout: 5_000 }).toBeGreaterThanOrEqual(1_200);
      lastAt = Date.now();
      await submitPassword(guest, `wrong password ${String(i)}`);
      await expect.poll(() => wire.of('received', 'room.denied').length, { message: `answer to attempt ${String(i)}` }).toBe(i + 1);
      if (i < attempts) await expect(dialog.getByText('Wrong password. Try again.')).toBeVisible();
    }
    // the sixth try, with the RIGHT password, is already refused: the attempts are charged before the password is looked at
    await expect.poll(() => Date.now() - lastAt, { message: 'pace of room.join', timeout: 5_000 }).toBeGreaterThanOrEqual(1_200);
    await submitPassword(guest, PASSWORD);
    await expect.poll(() => wire.of('received', 'room.denied').at(-1)?.raw ?? '', { message: 'the sixth answer' }).toContain('"detail":"password_blocked"');
    await expect(dialog.getByText('Too many wrong passwords from this connection.')).toBeVisible();
    await expect(dialog.getByTestId('pj-countdown')).toBeVisible();
    await expect(dialog.getByLabel('Room password')).toHaveCount(0); // the field is gone while blocked
    await expect(guest.dockLeave).toHaveCount(0);
    await expect(host.tileOf(guest)).toHaveCount(0);

    // a second browser of the same address is blocked too (the limiter keys on room and address): it never gets a password prompt that would work
    const second = await newParticipant('Second');
    await pressJoin(second, roomSlug);
    await expect(passwordDialog(second)).toBeVisible();
    await submitPassword(second, PASSWORD);
    await expect(second.dockLeave).toHaveCount(0);
    await expect(passwordDialog(second).getByText('Too many wrong passwords from this connection.')).toBeVisible({ timeout: 15_000 });
    await expect(host.tileOf(second)).toHaveCount(0);
  });

  test('removing the lock lets newcomers in without a password', async ({ roomSlug, newParticipant }) => {
    const host = await newParticipant('Host');
    const guest = await newParticipant('Guest');
    await host.join(roomSlug);
    await lockRoom(host, PASSWORD);

    await host.page.getByRole('button', { name: 'Moderation', exact: true }).click();
    await host.page.getByRole('menuitem', { name: 'Room lock…' }).click();
    await host.page.getByRole('dialog', { name: 'Room lock' }).getByRole('button', { name: 'Remove lock' }).click();
    await expect(host.page.getByRole('dialog', { name: 'Room lock' })).toHaveCount(0);

    await pressJoin(guest, roomSlug);
    await expect(guest.dockLeave).toBeVisible();
    await expect(passwordDialog(guest)).toHaveCount(0);
    await expect(host.tileOf(guest)).toBeVisible();
  });
});

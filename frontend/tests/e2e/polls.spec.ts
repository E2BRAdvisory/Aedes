import type { Locator } from '@playwright/test';

import { closeDialog, expect, openMore, tapWire, test } from './fixtures/features';
import { joinAll } from './fixtures/peers';
import type { Participant } from './fixtures/room';

/**
 * Polls E2E (P6-T06): three isolated browsers in one room. The host starts a poll, the others vote, change nothing by accident
 * (a vote is one choice), retract, and the counts and the voter names agree on all three pages at every step. An anonymous
 * poll shows the counts but never the names. Closing and deleting reach everybody.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

async function pollsDialog(p: Participant): Promise<Locator> {
  const dialog = p.page.getByRole('dialog', { name: 'Polls', exact: true });
  if (!(await dialog.isVisible())) await openMore(p, 'Polls');
  await expect(dialog).toBeVisible();
  return dialog;
}

function card(dialog: Locator, question: string): Locator {
  return dialog.getByRole('article', { name: question, exact: true });
}

async function createPoll(host: Participant, question: string, options: string[], anonymous = false): Promise<void> {
  const dialog = await pollsDialog(host);
  await dialog.getByRole('button', { name: 'New poll' }).click();
  await dialog.getByRole('textbox', { name: 'Question' }).fill(question);
  for (const [i, text] of options.entries()) {
    if (i >= 2) await dialog.getByRole('button', { name: 'Add option' }).click();
    await dialog.getByRole('textbox', { name: `Option ${String(i + 1)}` }).fill(text);
  }
  if (anonymous) await dialog.getByRole('switch', { name: 'Anonymous: voters are not shown' }).click();
  await dialog.getByRole('button', { name: 'Create poll' }).click();
  await expect(card(dialog, question)).toBeVisible();
}

async function vote(p: Participant, question: string, option: string): Promise<void> {
  const c = card(await pollsDialog(p), question);
  await c.getByRole('radio', { name: new RegExp(`^${option} `) }).check();
  await c.getByRole('button', { name: 'Vote', exact: true }).click();
  await expect(c.getByRole('button', { name: 'Retract my vote' })).toBeVisible();
}

/** The "Pizza 1 · 50%" label of an option on one page, as the accessible name of its radio. */
function option(p: Participant, question: string, text: string): Locator {
  return card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), question).getByRole('radio', { name: new RegExp(`^${text} `) });
}

async function expectCounts(all: readonly Participant[], question: string, counts: Record<string, string>): Promise<void> {
  for (const p of all) {
    for (const [text, label] of Object.entries(counts)) {
      await expect(option(p, question, text), `${p.name}: ${text}`).toHaveAccessibleName(`${text} ${label}`);
    }
  }
}

test.describe('polls', () => {
  test('vote, change and retract across three peers: the counts and the voter names agree everywhere', async ({ roomSlug, newParticipant }) => {
    const [alice, bob, carol] = await joinAll(newParticipant, roomSlug, 3);
    if (alice === undefined || bob === undefined || carol === undefined) throw new Error('three participants expected');
    const all = [alice, bob, carol];
    await createPoll(alice, 'Lunch?', ['Pizza', 'Sushi']);
    for (const p of [bob, carol]) await pollsDialog(p); // opened from the More menu: the "View polls" toast may be gone on a slow host
    await expectCounts(all, 'Lunch?', { Pizza: '0 · 0%', Sushi: '0 · 0%' });

    await vote(bob, 'Lunch?', 'Pizza');
    await expectCounts(all, 'Lunch?', { Pizza: '1 · 100%', Sushi: '0 · 0%' });
    for (const p of all) await expect(card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Lunch?').getByText('Voted by P2')).toBeVisible();

    await vote(carol, 'Lunch?', 'Sushi');
    await expectCounts(all, 'Lunch?', { Pizza: '1 · 50%', Sushi: '1 · 50%' });
    for (const p of all) await expect(card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Lunch?').getByText(/Voted by P3/)).toBeVisible();

    // Carol changes her mind: the vote moves, it is not counted twice
    const carolCard = card(await pollsDialog(carol), 'Lunch?');
    await carolCard.getByRole('button', { name: 'Retract my vote' }).click();
    await expect(carolCard.getByRole('button', { name: 'Vote', exact: true })).toBeVisible();
    await expectCounts(all, 'Lunch?', { Pizza: '1 · 100%', Sushi: '0 · 0%' });
    await vote(carol, 'Lunch?', 'Pizza');
    await expectCounts(all, 'Lunch?', { Pizza: '2 · 100%', Sushi: '0 · 0%' });

    // Bob retracts: one vote left
    const bobCard = card(await pollsDialog(bob), 'Lunch?');
    await bobCard.getByRole('button', { name: 'Retract my vote' }).click();
    await expectCounts(all, 'Lunch?', { Pizza: '1 · 100%', Sushi: '0 · 0%' });
    for (const p of all) await expect(card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Lunch?').getByText('Voted by P2')).toHaveCount(0);
  });

  test('an anonymous poll shows the counts and never the names', async ({ roomSlug, newParticipant }) => {
    const alice = await newParticipant('P1');
    const bob = await newParticipant('P2');
    const wires = [tapWire(alice.page), tapWire(bob.page)];
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    await createPoll(alice, 'Secret?', ['Yes', 'No'], true);
    await pollsDialog(bob);
    await vote(bob, 'Secret?', 'Yes');
    await expectCounts([alice, bob], 'Secret?', { Yes: '1 · 100%', No: '0 · 0%' });
    for (const p of [alice, bob]) {
      const c = card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Secret?');
      await expect(c.getByText('Anonymous', { exact: true })).toBeVisible();
      await expect(c.getByText(/Voted by/)).toHaveCount(0);
    }
    // not only hidden on the page: the server never sent the voters of an anonymous poll (02: `voters` is omitted)
    const updates = wires.flatMap((w) => w.of('received', 'poll.update'));
    expect(updates.length, 'poll updates were received').toBeGreaterThan(0);
    for (const w of wires) expect(w.all(), 'a voter list on the wire').not.toContain('"voters"');
  });

  test('the host closes a poll (voting stops everywhere) and deletes it (it disappears everywhere)', async ({ roomSlug, newParticipant }) => {
    const [alice, bob, carol] = await joinAll(newParticipant, roomSlug, 3);
    if (alice === undefined || bob === undefined || carol === undefined) throw new Error('three participants expected');
    await createPoll(alice, 'Ship it?', ['Yes', 'No']);
    for (const p of [bob, carol]) await pollsDialog(p);
    await vote(bob, 'Ship it?', 'Yes');

    const aliceCard = card(await pollsDialog(alice), 'Ship it?');
    await aliceCard.getByRole('button', { name: 'Close poll' }).click();
    for (const p of [alice, bob, carol]) {
      await expect(card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Ship it?').getByText('Closed', { exact: true })).toBeVisible();
    }
    // the closed poll takes no more votes: Carol has no "Vote" button to press
    await expect(card(carol.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Ship it?').getByRole('button', { name: 'Vote', exact: true })).toHaveCount(0);

    await aliceCard.getByRole('button', { name: 'Delete poll' }).click();
    await alice.page.getByRole('button', { name: 'Delete poll' }).last().click(); // the confirmation of "Delete this poll for everyone?"
    for (const p of [alice, bob, carol]) {
      await expect(card(p.page.getByRole('dialog', { name: 'Polls', exact: true }), 'Ship it?')).toHaveCount(0);
      await expect(p.page.getByText('No polls yet. Start one to ask the room.')).toBeVisible();
    }
    await closeDialog(alice, 'Polls');
  });
});

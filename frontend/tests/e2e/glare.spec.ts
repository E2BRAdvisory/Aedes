import type { Locator } from '@playwright/test';

import { expect, test, videoWidthOf, type Participant } from './fixtures/room';
import { failuresOf, forceRenegotiationAt, negotiationCounters, peerConnections } from './fixtures/stats';

/**
 * Glare (P6-T04): both peers change what they send at the same instant (screen share and camera toggle), the case that
 * makes two offers cross. Perfect Negotiation must converge: no pc ever reaches 'failed', both stay 'connected', the
 * screen tiles appear on both sides and the camera pictures keep decoding afterwards.
 */
/**
 * One mouse per page: two clicks issued at once on the SAME page interleave their mouse events and one of them is lost.
 * Each peer therefore clicks its controls back to back (the share is still pending in getDisplayMedia when the camera
 * toggle lands), and the two peers run at the same time on their own pages: that is where the offers cross.
 */
async function bothAtOnce(alice: Participant, bob: Participant, ...controls: ((p: Participant) => Locator)[]): Promise<void> {
  await Promise.all(
    [alice, bob].map(async (p) => {
      for (const control of controls) await control(p).click();
    }),
  );
}
const screen = (p: Participant): Locator => p.dockScreen;
const camera = (p: Participant): Locator => p.page.getByTestId('dock-cam');

async function expectConverged(...peers: Participant[]): Promise<void> {
  for (const p of peers) {
    await expect.poll(async () => (await peerConnections(p.page)).map((pc) => pc.connectionState), { message: `${p.name}: pc state`, timeout: 30_000 }).toEqual(['connected']);
    expect(await failuresOf(p.page), `${p.name} saw a failed pc`).toEqual([]);
    await expect.poll(async () => (await peerConnections(p.page)).map((pc) => pc.signalingState), { message: `${p.name}: negotiation settled` }).toEqual(['stable']);
  }
}

test('concurrent screen share and camera toggle on two peers converges without "failed" (no offer collision is asserted here: the share uses replaceTrack)', async ({ pair: { alice, bob } }) => {
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  await expect(bob.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });

  // round 1: both share the screen and both switch the camera off at the same time (each peer back to back)
  await bothAtOnce(alice, bob, screen, camera);
  for (const p of [alice, bob]) {
    await expect(p.screenTiles).toHaveCount(2); // the own share and the remote one
    await expect(p.page.getByTestId('sp-ind-camoff')).toHaveCount(2);
  }
  await expectConverged(alice, bob);

  // round 2: both stop sharing and switch the camera on again at the same time
  await bothAtOnce(alice, bob, screen, camera);
  for (const p of [alice, bob]) {
    await expect(p.screenTiles).toHaveCount(0);
    await expect(p.page.getByTestId('sp-ind-camoff')).toHaveCount(0);
  }
  await expectConverged(alice, bob);

  for (const [viewer, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} decodes ${other.name} after the glare` }).toBeGreaterThan(0);
  }
  for (const p of [alice, bob]) await expect(p.ice).toHaveAttribute('data-kind', 'direct');
});

test('screen share of one peer against the camera toggle of the other, repeated, stays connected', async ({ pair: { alice, bob } }) => {
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  for (let round = 0; round < 3; round++) {
    await Promise.all([alice.dockScreen.click(), camera(bob).click()]);
    await expect(bob.screenTiles).toHaveCount(1);
    await expect(alice.tileOf(bob).getByTestId('sp-ind-camoff')).toBeVisible();
    await Promise.all([alice.dockScreen.click(), camera(bob).click()]);
    await expect(bob.screenTiles).toHaveCount(0);
    await expect(alice.tileOf(bob).getByTestId('sp-ind-camoff')).toHaveCount(0);
  }
  await expectConverged(alice, bob);
});

test('crossing offers: both peers renegotiate at the same instant, a real collision is resolved and nothing fails', async ({ pair: { alice, bob } }) => {
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  await expect(bob.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  let collided = 0;
  // the instant is shared through the host clock; a few attempts because the signaling latency decides who wins the race
  for (let attempt = 0; attempt < 5 && collided === 0; attempt++) {
    const at = Date.now() + 500;
    await Promise.all([forceRenegotiationAt(alice.page, at), forceRenegotiationAt(bob.page, at)]);
    await expectConverged(alice, bob);
    const [a, b] = await Promise.all([negotiationCounters(alice.page), negotiationCounters(bob.page)]);
    collided = a.collisions + b.collisions;
  }
  expect(collided, 'at least one offer arrived while the receiver was not stable').toBeGreaterThan(0);
  // media still flows after the collision
  for (const [viewer, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} decodes ${other.name} after the collision` }).toBeGreaterThan(0);
  }
});

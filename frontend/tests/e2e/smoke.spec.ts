import { expect, test, videoWidthOf } from './fixtures/room';

/**
 * First end-to-end smoke (P4-T20): two isolated browser contexts go through the real Go server (signaling on /ws and the
 * embedded SPA) and a real RTCPeerConnection full-mesh, with Chromium's fake camera and microphone.
 * Every test joins its own room (`pair` fixture), so the tests are independent and can run in parallel on one server.
 */
test.describe('two participants in one room', () => {
  test('each sees the other video decoding (videoWidth > 0)', async ({ pair: { alice, bob } }) => {
    for (const [viewer, other] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      await expect(viewer.tileOf(other)).toBeVisible();
      await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} sees ${other.name}'s video` }).toBeGreaterThan(0);
      await expect.poll(() => videoWidthOf(viewer.ownTile()), { message: `${viewer.name} sees the own video` }).toBeGreaterThan(0);
    }
  });

  test('Limen shows "P2P Direct" on both sides', async ({ pair: { alice, bob } }) => {
    for (const p of [alice, bob]) {
      await expect(p.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
      await expect(p.ice.locator('.ae-ice__label[role="status"]')).toHaveText('P2P Direct');
    }
  });

  test('the mic toggle is reflected locally and on the other side', async ({ pair: { alice, bob } }) => {
    await expect(alice.dockMic).toHaveAccessibleName('Mute microphone');
    await expect(alice.ownTile().getByTestId('sp-ind-muted')).toHaveCount(0);
    await expect(bob.tileOf(alice).getByTestId('sp-ind-muted')).toHaveCount(0);

    await alice.dockMic.click();
    await expect(alice.dockMic).toHaveAccessibleName('Unmute microphone');
    await expect(alice.ownTile().getByTestId('sp-ind-muted')).toBeVisible();
    await expect(bob.tileOf(alice).getByTestId('sp-ind-muted')).toBeVisible();

    await alice.dockMic.click();
    await expect(alice.dockMic).toHaveAccessibleName('Mute microphone');
    await expect(alice.ownTile().getByTestId('sp-ind-muted')).toHaveCount(0);
    await expect(bob.tileOf(alice).getByTestId('sp-ind-muted')).toHaveCount(0);
  });

  test('without a screen share nobody sees a "screen" tile (the pre-negotiated screen transceiver is not a share)', async ({ pair: { alice, bob } }) => {
    // once the pair is up and the video decodes, the screen transceiver has long delivered its (empty) stream
    for (const [viewer, other] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} sees ${other.name}'s video` }).toBeGreaterThan(0);
    }
    for (const p of [alice, bob]) await expect(p.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
    await alice.page.waitForTimeout(1_500); // a phantom tile would be there by now
    for (const p of [alice, bob]) {
      await expect(p.screenTiles).toHaveCount(0);
      await expect(p.page.getByRole('group', { name: /\(screen\)/ })).toHaveCount(0);
    }
  });

  test('a screen share draws one screen tile on the other side and its stop removes it', async ({ pair: { alice, bob } }) => {
    await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
    await expect(bob.screenTiles).toHaveCount(0);
    await alice.dockScreen.click(); // the fake UI flag of Chromium picks a fake display
    await expect(bob.screenTiles).toHaveCount(1);
    await expect(alice.screenTiles).toHaveCount(1); // the own screen
    await alice.dockScreen.click();
    await expect(bob.screenTiles).toHaveCount(0);
    await expect(alice.screenTiles).toHaveCount(0);
  });

  test('leaving removes the tile on the other side and Limen goes back to "alone"', async ({ pair: { alice, bob } }) => {
    await expect(alice.tileOf(bob)).toBeVisible();
    await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });

    await bob.dockLeave.click();

    await expect(alice.tileOf(bob)).toHaveCount(0);
    await expect(alice.ownTile()).toBeVisible();
    await expect(alice.ice).toHaveAttribute('data-kind', 'alone');
    await expect(bob.dockLeave).toHaveCount(0);
  });
});

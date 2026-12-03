import { joinAll, expectFullMesh } from './fixtures/peers';
import { expect, test } from './fixtures/room';
import { cameraEncodings, expectedCameraRung, failuresOf, peerConnections } from './fixtures/stats';

/**
 * Full-mesh E2E (P6-T04): N isolated browser contexts through the real Go server. Every peer must decode N-1 remote
 * videos, every pc must be connected over a direct path, and the bitrate ladder of 01 section 6.5 (by k = N-1 remote
 * peers) must be applied to the camera senders. One unique room per test (the `roomSlug` fixture).
 * The 6-peer case is tagged @heavy (CPU-bound: 30 pcs and 6 encoders on one host); playwright.config.ts leaves it out
 * unless AEDES_E2E_HEAVY=1 (release checklist, item 1). The "full" case needs 8 members and is @heavy for the same reason.
 */
const MESH_TIMEOUT = 120_000;

for (const [count, tag] of [
  [2, ''],
  [3, ''],
  [4, ''],
  [5, ''],
  [6, ' @heavy'],
] as const) {
  test(`${String(count)} peers: each decodes ${String(count - 1)} remote videos, all pcs connected, ladder applied${tag}`, async ({ roomSlug, newParticipant }) => {
    test.setTimeout(MESH_TIMEOUT);
    const all = await joinAll(newParticipant, roomSlug, count);

    await expectFullMesh(all);

    for (const p of all) {
      await expect
        .poll(async () => (await peerConnections(p.page)).map((pc) => pc.connectionState), { message: `${p.name}: pcs`, timeout: 45_000 })
        .toEqual(Array.from({ length: count - 1 }, () => 'connected'));
      await expect(p.ice).toHaveAttribute('data-kind', 'direct', { timeout: 45_000 });
      expect(await failuresOf(p.page), `${p.name} saw a failed pc`).toEqual([]);
    }

    // bitrate ladder: applied with setParameters after the pcs connect and on every join (so poll)
    const rung = expectedCameraRung(count - 1);
    // literal rows of 01 section 6.5 next to the table of the app (k = remote peers): 1 -> 2.5 Mbit/s 30 fps, 2-3 -> 1.2 Mbit/s 30 fps,
    // 4-5 -> 600 kbit/s 24 fps, 6+ -> 350 kbit/s 20 fps. N=3 (k=2) and N=5 (k=4) sit on different rows, so an off-by-one in k shows (the 350 kbit/s row needs N>=7: not reached here).
    const literal = { 2: { maxBitrate: 2_500_000, maxFramerate: 30 }, 3: { maxBitrate: 1_200_000, maxFramerate: 30 }, 4: { maxBitrate: 1_200_000, maxFramerate: 30 }, 5: { maxBitrate: 600_000, maxFramerate: 24 }, 6: { maxBitrate: 600_000, maxFramerate: 24 } }[count];
    expect(rung, 'ladderFor and the literal row agree').toEqual(literal);
    for (const p of all) {
      await expect
        .poll(async () => (await cameraEncodings(p.page)).map((e) => ({ maxBitrate: e.maxBitrate, maxFramerate: e.maxFramerate })), {
          message: `${p.name}: ladder for k=${String(count - 1)}`,
          timeout: 30_000,
        })
        .toEqual(Array.from({ length: count - 1 }, () => rung));
    }
  });
}

test('the 9th participant is refused with "full" and the 8 members are not disturbed @heavy', async ({ roomSlug, newParticipant }) => {
  test.setTimeout(MESH_TIMEOUT * 2);
  const members = await joinAll(newParticipant, roomSlug, 8); // room.max_participants = 8 in config.e2e.yaml
  const ninth = await newParticipant('P9');
  await ninth.page.goto(`/join/${roomSlug}`);
  await expect(ninth.page.locator('.pj__state')).toHaveText('Microphone on · Camera on', { timeout: 10_000 });
  await ninth.page.getByLabel('Your name').fill(ninth.name);
  await ninth.page.getByRole('button', { name: 'Join room' }).click();

  await expect(ninth.page.getByText('This room is full.')).toBeVisible({ timeout: 20_000 });
  for (const m of members) {
    await expect.poll(async () => (await peerConnections(m.page)).map((pc) => pc.connectionState), { message: `${m.name}: pcs` }).toEqual(Array.from({ length: 7 }, () => 'connected'));
    expect(await failuresOf(m.page), `${m.name} saw a failed pc`).toEqual([]);
  }
  await expect(ninth.dockLeave).toHaveCount(0);
  for (const m of members) {
    await expect(m.tileOf(ninth)).toHaveCount(0);
    await expect(m.dockLeave).toBeVisible();
  }
});

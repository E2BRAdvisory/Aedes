import { expect, expectMediaBothWays, test, type Peer } from './fixtures/resilience';
import { peerConnections } from './fixtures/stats';

/**
 * Server restart (P6-T05, 02 section 4.8): SIGTERM makes the server announce `session.shutdown` and close every socket with
 * 4010. The clients show the "server is restarting" banner (media between the browsers keeps going), wait for the hint, and when
 * the server is back they start a fresh session and rejoin on their own: no end screen, no click.
 *
 * The server of this test is private (fixtures/serverProcess.ts): the shared one of the run must not go down.
 */

test('SIGTERM: both clients show the restart banner, then rejoin the room by themselves once the server is back', async ({ roomSlug, newPeer, startServer }) => {
  test.setTimeout(150_000);
  const server = await startServer();
  const alice: Peer = await newPeer('Alice', server);
  const bob: Peer = await newPeer('Bob', server);
  await alice.join(roomSlug);
  await bob.join(roomSlug);
  await expectMediaBothWays(alice, bob, 'video decodes before the restart');
  const aliceOnBob = await bob.peerIdOf(alice);

  const exit = server.stop('SIGTERM');
  for (const p of [alice, bob]) {
    await expect(p.banner('shutdown'), `${p.name}: shutdown banner`).toBeVisible({ timeout: 20_000 });
    await expect(p.banner('shutdown').getByRole('status')).toContainText('The server is restarting');
  }
  const info = await exit;
  expect(info.signal, 'the server stopped by itself on SIGTERM, it was not killed').toBeNull();
  expect(info.code, 'clean exit').toBe(0);
  // the process is gone: nobody could have rejoined yet, and the end screen (the "Join again" button) is NOT what the user gets
  await expect(alice.banner('shutdown')).toBeVisible();
  await expect(alice.page.getByRole('button', { name: 'Join again' })).toHaveCount(0);
  // media between the browsers does not depend on the server
  await expectMediaBothWays(alice, bob, 'video keeps decoding while the server is down');

  await server.start();

  for (const p of [alice, bob]) {
    await expect(p.banner(), `${p.name}: banner gone after the rejoin`).toHaveCount(0, { timeout: 60_000 });
    await expect(p.dockLeave).toBeVisible();
    await expect(p.page.locator('.ae-endstate')).toHaveCount(0);
  }
  // a new server knows nothing of the old sessions: both are new peers of a new room, and the mesh is rebuilt
  await expect(bob.tileOf(alice)).toHaveCount(1, { timeout: 30_000 });
  await expect(alice.tileOf(bob)).toHaveCount(1, { timeout: 30_000 });
  expect(await bob.peerIdOf(alice), 'Alice is a new peer after the restart').not.toBe(aliceOnBob);
  await expectMediaBothWays(alice, bob, 'video decodes after the rejoin');
  for (const p of [alice, bob]) {
    await expect.poll(async () => (await peerConnections(p.page)).map((pc) => pc.connectionState), { message: `${p.name}: one connected pc, the old ones are closed`, timeout: 30_000 }).toEqual(['connected']);
    await expect(p.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  }
});

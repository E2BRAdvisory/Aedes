import { expect, expectMediaBothWays, test, type NewPeer, type Peer, type StartServer } from './fixtures/resilience';
import { iceCounters, peerConnections, restartsOfFirst } from './fixtures/stats';
import { turnFromEnv, type TurnFixture } from './fixtures/turn';

/**
 * ICE recovery over a TURN relay (P6-T05, 02 section 8.5). The server hands out iceTransportPolicy=relay (turn.force_relay), so
 * the ONLY path between the two browsers is the coturn container of the run: stopping coturn is what "UDP is blocked" looks like
 * to the pair, and starting it again is the network coming back (its allocations are gone, like after a restart).
 *
 *  - short outage: ICE goes 'disconnected', the app asks for an ICE restart (same RTCPeerConnection, new credentials) and the pair
 *    recovers without being rebuilt;
 *  - long outage: the restarts cannot succeed, so after 3 failed restarts or 30 s the pair is REBUILT (a new RTCPeerConnection of
 *    the next generation), which connects once coturn is back.
 *
 * Needs the coturn container and the Docker socket: see fixtures/turn.ts and tests/e2e/run-in-docker.sh.
 */

const turn = turnFromEnv();

async function relayedPair(startServer: StartServer, newPeer: NewPeer, slug: string, t: TurnFixture): Promise<{ alice: Peer; bob: Peer }> {
  const server = await startServer({ turn: { urls: [t.url], secret: t.secret, forceRelay: true } });
  const alice = await newPeer('Alice', server);
  const bob = await newPeer('Bob', server);
  await alice.join(slug);
  await bob.join(slug);
  await expectMediaBothWays(alice, bob, 'video decodes over the relay');
  // Ocra / "relayed": the pair really goes through coturn (with force_relay there is no other way)
  await expect(alice.ice).toHaveAttribute('data-kind', 'relayed', { timeout: 30_000 });
  await expect(bob.ice).toHaveAttribute('data-kind', 'relayed', { timeout: 30_000 });
  return { alice, bob };
}

const connectionStates = async (p: Peer): Promise<string[]> => (await peerConnections(p.page)).map((pc) => pc.connectionState);

/** True while the page has at least one open pc and one of them is not connected (an empty list or a closed pc is NOT "lost the path"). */
const pathLost = async (p: Peer): Promise<boolean> => {
  const states = await connectionStates(p);
  return states.length > 0 && states.some((s) => s !== 'connected');
};

/** With CI set the ICE cases are part of the gate: no coturn means a failure, never a silent skip. */
const requireTurn = (process.env['CI'] ?? '') !== '';

test.describe('ICE recovery over TURN', () => {
  test.skip(typeof turn === 'string' && !requireTurn, typeof turn === 'string' ? turn : '');
  test.beforeEach(() => {
    if (typeof turn === 'string') throw new Error(`CI is set but there is no coturn for the ICE specs: ${turn}`);
  });
  // one coturn container for both cases: they stop and start it, so they must not overlap
  test.describe.configure({ mode: 'serial' });
  // a failing case must not leave the relay down for the next one
  test.afterEach(async () => {
    if (typeof turn !== 'string') await turn.start();
  });

  test('coturn is back before the restart: ICE restart recovers the same RTCPeerConnection, no rebuild', async ({ roomSlug, newPeer, startServer }) => {
    test.setTimeout(180_000);
    const t = turn as TurnFixture;
    const { alice, bob } = await relayedPair(startServer, newPeer, roomSlug, t);
    const createdAlice = (await iceCounters(alice.page)).created;
    const createdBob = (await iceCounters(bob.page)).created;

    await t.stop();
    // ICE notices the silence: the pair is no longer 'connected' on both sides
    for (const p of [alice, bob]) await expect.poll(() => pathLost(p), { message: `${p.name}: the pair loses the path`, timeout: 60_000 }).toBe(true);
    await t.start();

    // the app restarts ICE (it never does it on a healthy pair), and the pair comes back on a new allocation
    await expect
      .poll(async () => (await iceCounters(alice.page)).restarts + (await iceCounters(bob.page)).restarts, { message: 'an ICE restart was requested', timeout: 60_000 })
      .toBeGreaterThan(0);
    for (const p of [alice, bob]) await expect.poll(() => connectionStates(p), { message: `${p.name}: connected again`, timeout: 90_000 }).toEqual(['connected']);
    await expectMediaBothWays(alice, bob, 'video decodes after the ICE restart');
    await expect(alice.ice).toHaveAttribute('data-kind', 'relayed');

    expect((await iceCounters(alice.page)).created, 'Alice: same RTCPeerConnection, nothing was rebuilt').toBe(createdAlice);
    expect((await iceCounters(bob.page)).created, 'Bob: same RTCPeerConnection, nothing was rebuilt').toBe(createdBob);
  });

  test('coturn stays down: the restarts fail, the pair is rebuilt, and the new RTCPeerConnection connects once coturn is back', async ({ roomSlug, newPeer, startServer }) => {
    test.setTimeout(240_000);
    const t = turn as TurnFixture;
    const { alice, bob } = await relayedPair(startServer, newPeer, roomSlug, t);
    const createdAlice = (await iceCounters(alice.page)).created;
    const createdBob = (await iceCounters(bob.page)).created;
    const createdBefore = createdAlice + createdBob;

    await t.stop();
    // coturn is NOT started again until a rebuild has been seen: first the ICE restarts on the ORIGINAL pcs, which cannot work without a relay
    await expect
      .poll(async () => (await restartsOfFirst(alice.page, createdAlice)) + (await restartsOfFirst(bob.page, createdBob)), { message: 'an ICE restart was requested on the original pcs', timeout: 90_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => (await iceCounters(alice.page)).created + (await iceCounters(bob.page)).created, { message: 'the pair was rebuilt (a new RTCPeerConnection)', timeout: 150_000 })
      .toBeGreaterThan(createdBefore);
    await t.start();

    // a rebuild is counted (2 per 5 minutes), so the new generation must connect without further help
    for (const p of [alice, bob]) await expect.poll(() => connectionStates(p), { message: `${p.name}: the rebuilt pair connects`, timeout: 120_000 }).toEqual(['connected']);
    await expectMediaBothWays(alice, bob, 'video decodes after the rebuild');
    await expect(alice.ice).toHaveAttribute('data-kind', 'relayed', { timeout: 30_000 });
    await expect(bob.ice).toHaveAttribute('data-kind', 'relayed', { timeout: 30_000 });
  });
});

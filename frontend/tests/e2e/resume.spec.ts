import { assertOutageJudgeable, expect, expectMediaBothWays, framesDecoded, holdFor, holdUntil, test, type Peer } from './fixtures/resilience';
import { failuresOf, offersReceived, peerConnections, renegotiateOnce } from './fixtures/stats';

/**
 * Reconnection and resume (P6-T05, 02 section 4): the network of one browser goes away while the mesh keeps its media.
 *
 *  - up to the 30 s grace the session is RESUMED: same peer id for everybody, no `room.peer.left`, the RTCPeerConnection of the
 *    pair is never closed, and what happened meanwhile (chat, camera off) arrives once;
 *  - beyond the grace the server has dropped the peer: the client starts a fresh session and rejoins on its own, as a new peer.
 *
 * The signaling socket is cut with `NetworkControl` (see fixtures/network.ts: `setOffline` alone leaves an open WebSocket open).
 * Waits are polls with a timeout; the only time-based waits are the outage durations, which are the scenario. An outage is measured
 * and, when a loaded host stretched it past what a resume can survive, the test fails saying so (assertOutageJudgeable).
 *
 * "Reconnected" is proven by facts that need the server, not by the absence of the banner: a new WebSocket was opened, an event of
 * the user (hand raised) crosses the server and shows on the other side, and what the OTHER side sent through the server while
 * the socket was down (a WebRTC offer, a `webrtc.offer` relay: only the grace buffer can deliver it) is applied exactly once.
 */

const OFFLINE_MS = 10_000;

async function joinPair(newPeer: (name: string) => Promise<Peer>, slug: string): Promise<{ alice: Peer; bob: Peer }> {
  const alice = await newPeer('Alice');
  const bob = await newPeer('Bob');
  await alice.join(slug);
  await bob.join(slug);
  await expectMediaBothWays(alice, bob, 'video decodes before the fault');
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  await expect(bob.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  return { alice, bob };
}

/** The resume token of the tab (kept in sessionStorage by the signaling client): the session id says which session it is. */
function sessionIdOf(p: Peer): Promise<string | null> {
  return p.page.evaluate(() => {
    const raw = sessionStorage.getItem('aedes:session:v1');
    if (raw === null) return null;
    const v: unknown = JSON.parse(raw);
    return typeof v === 'object' && v !== null && typeof (v as { s?: unknown }).s === 'string' ? (v as { s: string }).s : null;
  });
}

test('offline for 10 s: same peer id, the pair is never rebuilt, media keeps flowing, chat arrives once', async ({ roomSlug, newPeer }) => {
  test.setTimeout(120_000);
  const { alice, bob } = await joinPair(newPeer, roomSlug);
  const aliceOnBob = await bob.peerIdOf(alice);
  const bobOnAlice = await alice.peerIdOf(bob);
  const session = await sessionIdOf(alice);
  expect(session, 'the tab holds a resume token').not.toBeNull();
  const pcsBefore = [(await peerConnections(alice.page)).length, (await peerConnections(bob.page)).length];

  await alice.openChat();
  await bob.openChat();
  await alice.sendChat('before the outage');
  await expect(bob.chatMessages('before the outage')).toHaveCount(1);

  await alice.net.drop();
  const droppedAt = Date.now();
  await expect(alice.banner('reconnecting')).toBeVisible();

  // the other side keeps talking while Alice has no signaling: the DataChannel and the media do not depend on it
  const framesAtDrop = await framesDecoded(bob.page);
  await bob.sendChat('while Alice is offline');
  await bob.page.getByTestId('dock-cam').click(); // camera off: a state Alice can only learn from the server
  await renegotiateOnce(bob.page); // an offer for Alice that can only reach her through the server: it waits in the grace buffer
  await holdUntil(droppedAt + OFFLINE_MS);
  await expect.poll(() => framesDecoded(bob.page), { message: 'Bob keeps decoding Alice during the outage' }).toBeGreaterThan(framesAtDrop);
  await expect(alice.chatMessages('while Alice is offline')).toHaveCount(1);
  const offersBefore = await offersReceived(alice.page);
  const socketsBefore = alice.net.opened;

  assertOutageJudgeable(droppedAt);
  await alice.net.restore();
  await expect.poll(() => alice.net.opened, { message: 'the client opened a new WebSocket', timeout: 30_000 }).toBeGreaterThan(socketsBefore);
  await expect(alice.banner()).toHaveCount(0);
  await expect(alice.dockLeave).toBeVisible();
  await expect(alice.tileOf(bob).getByTestId('sp-ind-camoff')).toBeVisible();
  // replay: the offer Bob sent while the socket was down is applied once, and Bob's side settles on its answer
  await expect.poll(() => offersReceived(alice.page), { message: 'the buffered offer reached Alice' }).toBe(offersBefore + 1);
  await expect.poll(async () => (await peerConnections(bob.page)).map((pc) => pc.signalingState), { message: 'Bob: negotiation settled' }).toEqual(['stable']);
  // the session works both ways again: a user event crosses the server and shows on the other side
  await alice.page.getByTestId('dock-hand').click();
  await expect(bob.page.getByTestId('sp-ind-hand')).toHaveCount(1);

  // same session, same peers, nothing rebuilt: no `room.peer.left` reached Bob, and no pc of either side was closed
  expect(await sessionIdOf(alice), 'resumed, not a new session').toBe(session);
  expect(await bob.peerIdOf(alice)).toBe(aliceOnBob);
  expect(await alice.peerIdOf(bob)).toBe(bobOnAlice);
  for (const [p, before] of [
    [alice, pcsBefore[0]],
    [bob, pcsBefore[1]],
  ] as const) {
    expect((await peerConnections(p.page)).map((pc) => pc.connectionState), `${p.name}: the pair is still the same connected pc`).toEqual(['connected']);
    expect(await p.page.evaluate(() => window.__aedesTap?.pcs.length), `${p.name}: no pc was created`).toBe(before);
    expect(await failuresOf(p.page), `${p.name} saw a failed pc`).toEqual([]);
  }

  // a message after the resume closes the episode: the DataChannel is ordered, so by now every duplicate would be on screen
  await alice.sendChat('after the resume');
  await expect(bob.chatMessages('after the resume')).toHaveCount(1);
  for (const p of [alice, bob]) {
    for (const text of ['before the outage', 'while Alice is offline', 'after the resume']) await expect(p.chatMessages(text), `${p.name}: "${text}" once`).toHaveCount(1);
  }
  expect(await offersReceived(alice.page), 'the replayed offer was not applied twice').toBe(offersBefore + 1);
});

test('offline for more than the 30 s grace: the server lets the peer go, the client rejoins on its own as a new peer @heavy', async ({ roomSlug, newPeer }) => {
  test.setTimeout(180_000);
  const { alice, bob } = await joinPair(newPeer, roomSlug);
  const aliceOnBob = await bob.peerIdOf(alice);
  const session = await sessionIdOf(alice);

  await alice.net.drop();
  await expect(alice.banner('reconnecting')).toBeVisible();
  // Alice stays away past the grace (30 s): the server lets her go and Bob is told that she left
  await expect(bob.tileOf(alice)).toHaveCount(0, { timeout: 50_000 });

  await alice.net.restore();
  // the resume is refused (grace over): fresh session, `room.join` again, a new peer for the others
  await expect(alice.banner()).toHaveCount(0, { timeout: 60_000 });
  await expect(alice.dockLeave).toBeVisible();
  await expect(bob.tileOf(alice)).toHaveCount(1, { timeout: 30_000 });
  expect(await bob.peerIdOf(alice), 'Alice is a new peer').not.toBe(aliceOnBob);
  await expect.poll(() => sessionIdOf(alice), { message: 'a new session' }).not.toBe(session);

  await expectMediaBothWays(alice, bob, 'video decodes after the rejoin');
  for (const p of [alice, bob]) {
    await expect.poll(async () => (await peerConnections(p.page)).map((pc) => pc.connectionState), { message: `${p.name}: one connected pc, the old ones are closed`, timeout: 30_000 }).toEqual(['connected']);
  }
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  // no end screen: the rejoin is not a kick
  await expect(alice.page.locator('.ae-endstate')).toHaveCount(0);
});

test('the signaling socket is killed and the token mint refused: the client backs off, resumes, and what was missed arrives once', async ({ roomSlug, newPeer }) => {
  test.setTimeout(120_000);
  const { alice, bob } = await joinPair(newPeer, roomSlug);
  const aliceOnBob = await bob.peerIdOf(alice);
  const session = await sessionIdOf(alice);
  const socketsBefore = alice.net.opened;
  const pcsBefore = (await peerConnections(bob.page)).length;
  await alice.openChat();
  await bob.openChat();

  await alice.net.cutSignaling();
  const cutAt = Date.now();
  await expect(alice.banner('reconnecting')).toBeVisible();
  await expect.poll(() => alice.net.openSockets).toBe(0);

  await bob.sendChat('first while cut');
  await bob.sendChat('second while cut');
  await bob.page.getByTestId('dock-cam').click();
  await expect(bob.page.getByTestId('sp-ind-camoff')).toHaveCount(1); // Bob's own tile
  await renegotiateOnce(bob.page); // an offer for Alice that only the server can carry: it waits in the grace buffer
  // the client keeps trying (every mint is refused) and does not give up inside the grace
  await expect.poll(() => alice.net.mintRefused, { message: 'the client retries the connection' }).toBeGreaterThan(0);
  await expect(alice.banner('reconnecting')).toBeVisible();
  const offersBefore = await offersReceived(alice.page);

  assertOutageJudgeable(cutAt);
  await alice.net.restoreSignaling();
  await expect.poll(() => alice.net.opened, { message: 'a new WebSocket was opened', timeout: 30_000 }).toBeGreaterThan(socketsBefore);
  await expect(alice.banner()).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => sessionIdOf(alice), { message: 'resumed, not a new session' }).toBe(session);
  expect(await bob.peerIdOf(alice), 'Bob never saw Alice leave').toBe(aliceOnBob);
  expect((await peerConnections(bob.page)).length).toBe(pcsBefore);
  await expect(alice.tileOf(bob).getByTestId('sp-ind-camoff')).toBeVisible();
  // replay: the offer sent while the socket was down arrives once, and Bob's side settles on the answer
  await expect.poll(() => offersReceived(alice.page), { message: 'the buffered offer reached Alice' }).toBe(offersBefore + 1);
  await expect.poll(async () => (await peerConnections(bob.page)).map((pc) => pc.signalingState), { message: 'Bob: negotiation settled' }).toEqual(['stable']);
  // the session works both ways again: a user event crosses the server and shows on the other side
  await alice.page.getByTestId('dock-hand').click();
  await expect(bob.page.getByTestId('sp-ind-hand')).toHaveCount(1);

  await bob.sendChat('closing message');
  await expect(alice.chatMessages('closing message')).toHaveCount(1);
  for (const text of ['first while cut', 'second while cut']) {
    await expect(alice.chatMessages(text), `"${text}" once on Alice`).toHaveCount(1);
    await expect(bob.chatMessages(text), `"${text}" once on Bob`).toHaveCount(1);
  }
  expect(await offersReceived(alice.page), 'the replayed offer was not applied twice').toBe(offersBefore + 1);
  expect(await failuresOf(alice.page)).toEqual([]);
  expect(await failuresOf(bob.page)).toEqual([]);
});

/**
 * A second browser profile (own BroadcastChannel, so the tabs of one profile cannot tell each other apart) that starts with a copy
 * of Alice's resume token takes her session over: what a duplicated tab or a second device with the same session looks like to the
 * server. Returns when Alice's first tab shows the 4007 end screen.
 */
async function takeOver(newPeer: (name: string) => Promise<Peer>, slug: string): Promise<{ alice: Peer; bob: Peer; clone: Peer; aliceOnBob: string; socketsAtEnd: number }> {
  const { alice, bob } = await joinPair(newPeer, slug);
  const aliceOnBob = await bob.peerIdOf(alice);
  const stored = await alice.page.evaluate(() => sessionStorage.getItem('aedes:session:v1'));
  expect(stored, 'the tab holds a resume token').not.toBeNull();
  const clone = await newPeer('Alice');
  await clone.context.addInitScript((token: string) => {
    if (sessionStorage.getItem('aedes:session:v1') === null) sessionStorage.setItem('aedes:session:v1', token);
  }, stored ?? '');
  await clone.join(slug);
  // the later resume wins; the earlier tab is closed with 4007 and shows the end screen, not the room
  await expect(alice.page.getByRole('heading', { name: 'Session opened elsewhere' })).toBeVisible({ timeout: 20_000 });
  await expect(alice.page.getByRole('button', { name: 'Use here' })).toBeVisible();
  return { alice, bob, clone, aliceOnBob, socketsAtEnd: alice.net.opened };
}

test('a cloned session takes the session over: the first tab gets 4007 and offers "Use here", it never resumes by itself', async ({ roomSlug, newPeer }) => {
  test.setTimeout(120_000);
  const { alice, bob, clone, aliceOnBob, socketsAtEnd } = await takeOver(newPeer, roomSlug);
  await holdFor(3_000); // a negative check needs a window: the client must not reconnect on its own
  expect(alice.net.opened, 'no automatic reconnection after 4007').toBe(socketsAtEnd);
  // the session is the same one, now held by the clone: Bob did not see anybody leave
  expect(await bob.peerIdOf(alice)).toBe(aliceOnBob);
  await expect(clone.dockLeave).toBeVisible();
});

// "Use here" starts a fresh session ([02] 4.7). With room.unique_names (the default) the display name is still held by the session that
// took over, so the join of the fresh session is answered room.name_taken. The tab must not wait on "Connecting..." for good: it goes
// back to the prejoin with the usual name error (same as a normal join), and once the name is free the same prejoin gets the user back.
test('"Use here" while the other tab still holds the name: back to the prejoin with the name error, then the room once the name is free', async ({ roomSlug, newPeer }) => {
  test.setTimeout(120_000);
  const { alice, bob, clone, socketsAtEnd } = await takeOver(newPeer, roomSlug);

  await alice.page.getByRole('button', { name: 'Use here' }).click();
  await expect.poll(() => alice.net.opened, { message: 'a new WebSocket for the fresh session', timeout: 30_000 }).toBeGreaterThan(socketsAtEnd);
  // the refusal takes the user to the prejoin: the end screen is gone, there is no room on screen, and the error is the one of a normal join
  await expect(alice.page.getByRole('heading', { name: 'Session opened elsewhere' })).toHaveCount(0);
  await expect(alice.page.getByText('That name is already used in this room. Choose another.')).toBeVisible({ timeout: 30_000 });
  await expect(alice.page.getByRole('button', { name: 'Join room' })).toBeVisible();
  await expect(alice.dockLeave).toHaveCount(0);
  await expect(alice.page.getByLabel('Your name')).toBeFocused();

  // the other tab goes away: its session ends and the name is free
  await clone.context.close();
  await expect(bob.tileOf(alice)).toHaveCount(0, { timeout: 30_000 });
  await alice.page.getByRole('button', { name: 'Join room' }).click();
  await expect(alice.dockLeave).toBeVisible({ timeout: 30_000 });
  await expect(alice.ice).toHaveAttribute('data-kind', 'direct', { timeout: 30_000 });
  await expectMediaBothWays(alice, bob, 'video decodes after "Use here"');
  // and a user event crosses the server
  await alice.page.getByTestId('dock-hand').click();
  await expect(bob.page.getByTestId('sp-ind-hand')).toHaveCount(1);
});

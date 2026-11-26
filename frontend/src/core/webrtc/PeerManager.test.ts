import { describe, expect, it, vi, type MockInstance } from 'vitest';
import type { CoreEvents } from '../events/EventBus';
import type { PeerManager } from './PeerManager';
import { PeerSession } from './PeerSession';
import { FakePcFactory, settle } from './testing/FakePeerConnection';
import { MeshNet, idOf, type Node } from './testing/meshNet';

/** Joins nodes in order (each one lists the earlier ones), negotiates and connects everything. */
async function mesh(count: number, options?: Parameters<MeshNet['add']>[1]): Promise<{ net: MeshNet; nodes: Node[] }> {
  const net = new MeshNet();
  const nodes: Node[] = [];
  for (let i = 1; i <= count; i++) {
    const node = net.add(i, options);
    nodes.push(node);
    net.join(node);
    await net.drain();
  }
  net.connectAll();
  await net.drain();
  return { net, nodes };
}

function expectPairConverged(a: Node, b: Node): void {
  const sa = a.manager.get(b.id) as PeerSession;
  const sb = b.manager.get(a.id) as PeerSession;
  for (const s of [sa, sb]) {
    expect(s.status).toBe('active');
    expect(s.snapshot().signalingState).toBe('stable');
    expect(s.snapshot().iceConnectionState).toBe('connected');
  }
  expect(sa.gen).toBe(sb.gen);
  expect(sa.roleMap()).toEqual(sb.roleMap());
  expect(Object.keys(sa.roleMap())).toHaveLength(4);
}

function allClosed(node: Node): void {
  expect(node.factory.created.length).toBeGreaterThan(0);
  for (const pc of node.factory.created) {
    expect(pc.connectionState).toBe('closed');
    expect(pc.listenerCount()).toBe(0);
    for (const ch of pc.channels) {
      expect(ch.readyState).toBe('closed');
      expect(ch.closeCalls).toBeGreaterThan(0);
    }
  }
}

describe('PeerManager: creation', () => {
  it('room.joined creates initiator sessions, room.peer.joined a responder (no transceivers, no channels)', async () => {
    const net = new MeshNet();
    const n1 = net.add(1);
    const n2 = net.add(2);
    const added: string[] = [];
    n1.manager.on('added', (e) => added.push(`${e.peerId}:${String(e.initiator)}`));
    n2.manager.on('added', (e) => added.push(`${e.peerId}:${String(e.initiator)}`));
    net.join(n1);
    expect(n1.manager.size).toBe(0);
    net.join(n2);
    // n1 existing member: responder; n2 joiner: initiator
    expect(added).toEqual([`${n1.id}:true`, `${n2.id}:false`]);
    expect(n1.manager.get(n2.id)?.status).toBe('awaiting-offer');
    expect(n1.factory.created[0]?.transceivers).toHaveLength(0);
    expect(n1.factory.created[0]?.channels).toHaveLength(0);
    expect(n2.factory.created[0]?.transceivers).toHaveLength(4);
    await net.drain();
    net.connectAll();
    await net.drain();
    expectPairConverged(n1, n2);
    expect(net.sent.filter((m) => m.type === 'webrtc.offer')).toHaveLength(1);
    expect(n1.warnings).toEqual([]);
    expect(n2.warnings).toEqual([]);
  });

  it('a 4-peer mesh converges on every pair and creates exactly one PC per pair side', async () => {
    const { net, nodes } = await mesh(4);
    for (const n of nodes) expect(n.manager.size).toBe(3);
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) expectPairConverged(nodes[i] as Node, nodes[j] as Node);
    for (const n of nodes) {
      expect(n.factory.created).toHaveLength(3);
      expect(n.warnings).toEqual([]);
      for (const pc of n.factory.created) expect(pc.errors).toEqual([]);
    }
    expect(net.queued).toBe(0);
  });

  it('ignores itself in the list, a duplicate room.peer.joined and signals from unknown senders (identity from senderId only)', async () => {
    const net = new MeshNet();
    const n1 = net.add(1);
    const n2 = net.add(2);
    net.join(n1);
    net.join(n2);
    await net.drain();
    const before = n1.factory.created.length;
    n1.bus.emit('room.peer.joined', { type: 'room.peer.joined', payload: { peer: { peerId: n2.id } } } as unknown as CoreEvents['room.peer.joined']);
    n1.bus.emit('room.peer.joined', { type: 'room.peer.joined', payload: { peer: { peerId: n1.id } } } as unknown as CoreEvents['room.peer.joined']);
    expect(n1.manager.size).toBe(1);
    // an offer from a stranger that names a known peer in its payload must not reach that session
    n1.bus.emit('webrtc.offer', { type: 'webrtc.offer', senderId: idOf(9), payload: { gen: 5, sdp: 'x', from: n2.id, peerId: n2.id } } as unknown as CoreEvents['webrtc.offer']);
    await settle();
    expect(n1.manager.get(n2.id)?.gen).toBe(1);
    expect(n1.factory.created).toHaveLength(before);
    expect(n1.warnings).toEqual([]);
  });
});

describe('PeerManager: lifecycle table', () => {
  type Row = { name: string; act: (net: MeshNet, nodes: Node[]) => void; after: number; oldClosed: number };
  const emitJoined = (node: Node, roomId: string, peers: string[]): void => {
    node.bus.emit('room.joined', { type: 'room.joined', payload: { roomId, mainRoomId: roomId, resumed: false, self: { peerId: node.id }, peers: peers.map((peerId) => ({ peerId })), ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']);
  };
  const rows: Row[] = [
    { name: 'room.peer.left of one peer', act: (_n, [, , n3]) => { (n3 as Node).bus.emit('room.peer.left', { type: 'room.peer.left', payload: { peerId: idOf(1), reason: 'left' } } as unknown as CoreEvents['room.peer.left']); }, after: 1, oldClosed: 1 },
    { name: 'session.kicked', act: (_n, [, , n3]) => { (n3 as Node).bus.emit('session.kicked', { type: 'session.kicked', payload: { kind: 'kick', banned: false } } as unknown as CoreEvents['session.kicked']); }, after: 0, oldClosed: 2 },
    { name: 'room.exit', act: (_n, [, , n3]) => { (n3 as Node).bus.emit('room.exit', { reason: 'user' }); }, after: 0, oldClosed: 2 },
    { name: 'breakout hop (room.joined of another, empty room)', act: (_n, [, , n3]) => { emitJoined(n3 as Node, 'room-b', []); }, after: 0, oldClosed: 2 },
    { name: 'breakout hop into a room with members', act: (_n, [, , n3]) => { emitJoined(n3 as Node, 'room-b', [idOf(8)]); }, after: 1, oldClosed: 2 },
    { name: 'definitive signaling close', act: (_n, [, , n3]) => { (n3 as Node).bus.emit('signaling.state', { state: 'closed' }); }, after: 0, oldClosed: 2 },
    { name: 'a fresh (non resumed) room.joined of the same room', act: (_n, [n1, n2, n3]) => { emitJoined(n3 as Node, 'room-a', [(n1 as Node).id, (n2 as Node).id]); }, after: 2, oldClosed: 2 },
  ];
  it.each(rows)('$name closes the PCs of the destroyed sessions', async ({ act, after, oldClosed }) => {
    const { net, nodes } = await mesh(3);
    const n3 = nodes[2] as Node;
    const pcsBefore = [...n3.factory.created];
    const removed: string[] = [];
    n3.manager.on('removed', (e) => removed.push(e.peerId));
    act(net, nodes);
    expect(n3.manager.size).toBe(after);
    expect(removed).toHaveLength(oldClosed);
    expect(pcsBefore.filter((pc) => pc.connectionState === 'closed')).toHaveLength(oldClosed);
    expect(pcsBefore.filter((pc) => pc.connectionState !== 'closed' && pc.listenerCount() === 0)).toHaveLength(0);
    expect(n3.manager.openPeerConnections).toBe(after);
  });

  it('a session re-created after room.peer.left starts again at generation 1', async () => {
    const { net, nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    // push the pair to generation 2 first
    n1.factory.current.setIceState('failed');
    net.clock.advance(31_000);
    await net.drain();
    expect((n1.manager.get(n2.id) as PeerSession).gen).toBeGreaterThan(1);
    net.leave(n2);
    expect(n1.manager.has(n2.id)).toBe(false);
    net.join(n2);
    await net.drain();
    expect((n1.manager.get(n2.id) as PeerSession).gen).toBe(1);
  });

  it('a peer leaving in the middle of our offer: the late answer is dropped, nothing leaks or rejects', async () => {
    const net = new MeshNet();
    const n1 = net.add(1);
    const n2 = net.add(2);
    net.join(n1);
    net.join(n2); // n2 offers
    await settle();
    expect(net.queued).toBeGreaterThan(0);
    net.leave(n1); // n1 (the answerer) disappears before it can answer
    expect(n2.manager.size).toBe(0);
    await net.drain();
    allClosed(n2);
    expect(n2.warnings).toEqual([]);
  });

  it('the answerer leaving while it applies the offer: its session is released', async () => {
    const net = new MeshNet();
    const n1 = net.add(1);
    const n2 = net.add(2);
    net.join(n1);
    net.join(n2);
    await settle();
    net.deliverOne(); // the offer reaches n1, setRemoteDescription is in flight
    net.leave(n2);
    expect(n1.manager.size).toBe(0);
    await net.drain();
    allClosed(n1);
    expect(n1.warnings).toEqual([]);
  });

  it('a peer joining while the others are still negotiating does not disturb them', async () => {
    const net = new MeshNet();
    const [n1, n2, n3] = [net.add(1), net.add(2), net.add(3)];
    net.join(n1);
    net.join(n2); // n2 -> n1 offer in flight
    await settle();
    net.join(n3); // n3 joins before the first exchange ends
    await net.drain();
    net.connectAll();
    await net.drain();
    expectPairConverged(n1, n2);
    expectPairConverged(n1, n3);
    expectPairConverged(n2, n3);
    for (const n of [n1, n2, n3]) expect(n.warnings).toEqual([]);
  });
});

describe('PeerManager: resume reconciliation', () => {
  const resumed = (node: Node, peerIds: string[]): void => {
    node.bus.emit('room.joined', { type: 'room.joined', payload: { roomId: 'room-a', mainRoomId: 'room-a', resumed: true, self: { peerId: node.id }, peers: peerIds.map((peerId) => ({ peerId })), ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']);
  };

  it('destroys orphans, creates responders for peers that joined while away, resyncs only the pairs that are not connected', async () => {
    const { net, nodes } = await mesh(3);
    const n3 = nodes[2] as Node;
    const [n1, n2] = nodes as [Node, Node];
    // pair n3<->n2 is not connected any more, n3<->n1 is
    (n3.manager.get(n2.id) as PeerSession); // exists
    const pc2 = n3.factory.created[1];
    pc2?.setIceState('disconnected');
    const sentBefore = net.sent.length;
    const stranger = idOf(7);
    net.nodes.set(stranger, { ...n1, id: stranger }); // never delivered: only a listed id
    resumed(n3, [n2.id, stranger]); // n1 is gone (orphan), a new peer appears
    net.nodes.delete(stranger);
    expect(n3.manager.has(n1.id)).toBe(false);
    expect(n3.manager.get(stranger)?.status).toBe('awaiting-offer');
    const restarts = net.sent.slice(sentBefore).filter((m) => m.type === 'webrtc.restart');
    expect(restarts).toHaveLength(1);
    expect(restarts[0]).toMatchObject({ from: n3.id, to: n2.id, payload: { reason: 'resync' } });
    expect(n3.manager.openPeerConnections).toBe(2); // n2 (rebuilt) and the stranger responder
  });

  it('a resume with no local state (page reload) restarts at generation 2 and then offers', async () => {
    const { net, nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    // n2 "reloads": a brand new manager on the same bus identity would hold no sessions; emulate with a fresh node
    n2.manager.teardownAll();
    n2.bus.emit('room.exit', { reason: 'navigate' });
    const sent = net.sent.length;
    resumed(n2, [n1.id]);
    const fresh = net.sent.slice(sent);
    expect(fresh.map((m) => m.type)).toEqual(['webrtc.restart']);
    expect(fresh[0]).toMatchObject({ from: n2.id, to: n1.id, payload: { gen: 2, reason: 'resync' } });
    await net.drain();
    net.connectAll();
    await net.drain();
    expect(net.sent.slice(sent).filter((m) => m.type === 'webrtc.offer')[0]?.payload).toMatchObject({ gen: 2 });
    expectPairConverged(n1, n2);
    expect(n2.manager.get(n1.id)?.gen).toBe(2);
  });

  it('a connected pair is left alone by the resume', async () => {
    const { net, nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    const sent = net.sent.length;
    resumed(n2, [n1.id]);
    await net.drain();
    expect(net.sent.length).toBe(sent);
    expectPairConverged(n1, n2);
  });
});

describe('PeerManager: failed pairs and retry', () => {
  /** n1 impolite initiator, n2 responder; drives n1 to the give-up like the PeerSession tests do. */
  async function giveUp(before?: (n1: Node, n2: Node) => void): Promise<{ net: MeshNet; n1: Node; n2: Node }> {
    const net = new MeshNet();
    const n2 = net.add(2);
    const n1 = net.add(1);
    net.join(n2);
    net.join(n1);
    await net.drain();
    net.connectAll();
    await net.drain();
    before?.(n1, n2);
    for (let i = 0; i < 3; i++) {
      net.clock.advance(31_000);
      n1.factory.current.setIceState('failed');
      await net.drain();
      net.clock.advance(31_000);
      await net.drain();
    }
    return { net, n1, n2 };
  }

  it('exposes `failed` on the bus (and the snapshot) when a pair gives up, and a new generation clears it', async () => {
    const { net, n1, n2 } = await giveUp();
    expect(n1.manager.get(n2.id)?.status).toBe('failed');
    expect(n1.manager.snapshot()).toEqual([{ peerId: n2.id, status: 'failed', gen: expect.any(Number) as number, failed: true }]);
    expect(n1.events.some((e) => e.type === 'peer.connection' && (e.payload as { failed?: boolean }).failed === true)).toBe(true);
    // the give-up is local to each side: the retry is offered (and works) from both
    n1.manager.retry(n2.id);
    n2.manager.retry(n1.id);
    await net.drain();
    net.connectAll();
    await net.drain();
    expect(n1.manager.snapshot()[0]?.failed).toBe(false);
    expect(n2.manager.snapshot()[0]?.failed).toBe(false);
    const last = n1.events.filter((e) => e.type === 'peer.connection').pop()?.payload as { ice?: string };
    expect(last.ice).toBe('connected');
    expectPairConverged(n1, n2);
  });

  it('a retry asked from a listener of the `failed` event is deferred, never run inside the emission', async () => {
    let inside = -1;
    let asked = 0;
    let retrySpy: MockInstance<PeerSession['retry']> | undefined;
    const { net, n1, n2 } = await giveUp((a, b) => {
      retrySpy = vi.spyOn(a.manager.get(b.id) as PeerSession, 'retry');
      a.bus.on('peer.connection', (p) => {
        if (p.failed !== true || asked > 0) return;
        asked++;
        a.manager.retry(p.peerId); // a UI that auto-retries
        inside = retrySpy?.mock.calls.length ?? -1;
      });
    });
    expect(asked).toBe(1);
    expect(inside).toBe(0); // not called synchronously inside the emission
    expect(retrySpy).toHaveBeenCalledTimes(1); // but it did run, after it
    net.connectAll();
    await net.drain();
    expect(n1.manager.get(n2.id)?.status).toBe('active');
    expect(n1.warnings).toEqual([]);
  });

  it('commands asked while a session is emitting run after it (microtask); signals keep their order', async () => {
    const { nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    const session = n1.manager.get(n2.id) as PeerSession;
    const handle = vi.spyOn(session, 'handleSignal');
    const resync = vi.spyOn(session, 'resync');
    const destroyed: string[] = [];
    n1.manager.on('removed', (e) => destroyed.push(e.peerId));
    let inside: number | undefined;
    const off = n1.bus.on('peer.connection', () => {
      off();
      const msg = (n: number): CoreEvents['webrtc.ice'] => ({ type: 'webrtc.ice', senderId: n2.id, payload: { gen: 1, candidate: `c${String(n)}`, sdpMid: '0', sdpMLineIndex: 0 } }) as unknown as CoreEvents['webrtc.ice'];
      n1.bus.emit('webrtc.ice', msg(1));
      n1.bus.emit('webrtc.ice', msg(2));
      n1.manager.resyncAll();
      n1.manager.destroy(n2.id);
      inside = handle.mock.calls.length + resync.mock.calls.length + destroyed.length;
    });
    // a state change of the session's PC makes the session emit `peer.connection` on the bus
    n1.factory.current.setIceState('checking');
    expect(inside).toBe(0); // nothing ran inside the emission
    // the bus emits made by the listener itself are not session emissions: signals went through the queue only if
    // the manager was emitting; here the deferred ones are the commands
    await settle();
    expect(resync).toHaveBeenCalled();
    expect(destroyed).toEqual([n2.id]);
    const gens = handle.mock.calls.map(([m]) => (m.payload as { candidate?: string }).candidate);
    expect(gens.slice(0, 2)).toEqual(['c1', 'c2']);
  });
});

describe('PeerManager: room events raised from inside a session emission', () => {
  it('are applied after it, in order (exit, then a join of another room), without closing the new sessions', async () => {
    const { nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    const old = [...n1.factory.created];
    const session = n1.manager.get(n2.id) as PeerSession;
    const closeSpy = vi.spyOn(session, 'close');
    let seenInside = -1;
    const off = n1.bus.on('peer.connection', () => {
      off();
      n1.bus.emit('room.exit', { reason: 'navigate' });
      n1.bus.emit('room.joined', { type: 'room.joined', payload: { roomId: 'room-b', mainRoomId: 'room-b', resumed: false, self: { peerId: n1.id }, peers: [{ peerId: idOf(9) }], ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']);
      seenInside = closeSpy.mock.calls.length;
    });
    n1.factory.current.setIceState('checking');
    expect(seenInside).toBe(0);
    await settle();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(old.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(n1.manager.peerIds()).toEqual([idOf(9)]);
    expect(n1.manager.openPeerConnections).toBe(1);
  });
});

describe('PeerManager: teardown (RK-5)', () => {
  it('teardownAll() closes every PC, channel, listener and timer, and reports no leak', async () => {
    const { net, nodes } = await mesh(4);
    for (const n of nodes) {
      const report = n.manager.teardownAll();
      expect(report).toEqual({ sessions: 3, peerConnections: 3, leaked: 0 });
      expect(n.manager.size).toBe(0);
      expect(n.manager.openPeerConnections).toBe(0);
      allClosed(n);
    }
    expect(net.clock.pending).toBe(0);
  });

  it('forces a PC that a session left open, reports it, and throws only when assertClosed is on', async () => {
    const leaky: Parameters<MeshNet['add']>[1] = {
      manager: {
        createSession: (options) => {
          const session = new PeerSession(options);
          session.close = () => undefined; // a defective session that forgets its PC
          return session;
        },
      },
    };
    for (const strict of [true, false]) {
      const net = new MeshNet();
      const n1 = net.add(1);
      const n2 = net.add(2, { ...leaky, manager: { ...leaky.manager, assertClosed: strict } });
      net.join(n1);
      net.join(n2);
      await net.drain();
      expect(n2.manager.openPeerConnections).toBe(1);
      let report: ReturnType<PeerManager['teardownAll']> | undefined;
      if (strict) expect(() => n2.manager.teardownAll()).toThrow(/not closed/);
      else report = n2.manager.teardownAll();
      if (report !== undefined) expect(report).toEqual({ sessions: 1, peerConnections: 1, leaked: 1 });
      expect(n2.factory.created.every((pc) => pc.connectionState === 'closed')).toBe(true); // forced, not left open
      expect(JSON.stringify(n2.warnings)).toContain('left open');
      expect(n2.manager.size).toBe(0);
    }
  });

  it('dispose() also removes every bus subscription and ignores later events', async () => {
    const { nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    n1.manager.dispose();
    for (const type of ['room.joined', 'room.peer.joined', 'room.peer.left', 'session.kicked', 'room.exit', 'signaling.state', 'webrtc.offer', 'webrtc.answer', 'webrtc.ice', 'webrtc.restart'] as const) {
      expect(n1.bus.listenerCount(type)).toBe(0);
    }
    n1.bus.emit('room.peer.joined', { type: 'room.peer.joined', payload: { peer: { peerId: n2.id } } } as unknown as CoreEvents['room.peer.joined']);
    expect(n1.manager.size).toBe(0);
    expect(n1.manager.dispose()).toEqual({ sessions: 0, peerConnections: 0, leaked: 0 });
  });
});

describe('PeerManager: ICE configuration', () => {
  it('setIceConfiguration reaches every live PC and the sessions created afterwards', async () => {
    const { net, nodes } = await mesh(3);
    const n3 = nodes[2] as Node;
    const config: RTCConfiguration = { iceServers: [{ urls: ['turn:t.example:3478'], username: 'u', credential: 'c' }], iceTransportPolicy: 'relay' };
    n3.manager.setIceConfiguration(config);
    for (const pc of n3.factory.created) expect(pc.configuration).toEqual(config);
    const n4 = net.add(4);
    n4.manager.setIceConfiguration(config);
    net.join(n4);
    expect(n4.factory.created.every((pc) => pc.configuration === config)).toBe(true);
    expect(JSON.stringify(n3.warnings)).not.toContain('credential');
  });
});

describe('PeerManager: resume without local state against a remote that is ahead (02 section 8.3 rule 4)', () => {
  const reload = (node: Node, peers: string[]): void => {
    node.manager.teardownAll();
    node.bus.emit('room.exit', { reason: 'navigate' });
    node.bus.emit('room.joined', { type: 'room.joined', payload: { roomId: 'room-a', mainRoomId: 'room-a', resumed: true, self: { peerId: node.id }, peers: peers.map((peerId) => ({ peerId })), ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']);
  };
  /** Pushes the pair to `gen` with manual retries (the quota window is cleared between them). */
  async function pairAtGen(gen: number): Promise<{ net: MeshNet; n1: Node; n2: Node }> {
    const { net, nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    while ((n2.manager.get(n1.id) as PeerSession).gen < gen) {
      (n2.manager.get(n1.id) as PeerSession).retry();
      await net.drain();
      net.connectAll();
      await net.drain();
      net.clock.advance(6 * 60_000);
    }
    expect((n1.manager.get(n2.id) as PeerSession).gen).toBe(gen);
    return { net, n1, n2 };
  }

  it.each([4, 20])('the remote at gen %i and the pair is connected: both end stable on the same generation without waiting for ICE', async (gen) => {
    const { net, n1, n2 } = await pairAtGen(gen);
    reload(n2, [n1.id]);
    await net.drain();
    const a = n1.manager.get(n2.id) as PeerSession;
    const b = n2.manager.get(n1.id) as PeerSession;
    expect(a.gen).toBeGreaterThan(gen);
    expect(b.gen).toBe(a.gen);
    expect(a.snapshot().signalingState).toBe('stable');
    expect(b.snapshot().signalingState).toBe('stable');
    expect(a.roleMap()).toEqual(b.roleMap());
    expect(Object.keys(b.roleMap())).toHaveLength(4);
    net.connectAll();
    await net.drain();
    expectPairConverged(n1, n2);
    expect(n1.warnings).toEqual([]);
    expect(n2.warnings).toEqual([]);
  });
});

describe('PeerManager: robustness', () => {
  it('a deferred retry/resync on a peer that was destroyed (or came back) meanwhile is discarded', async () => {
    const { net, nodes } = await mesh(2);
    const [n1, n2] = nodes as [Node, Node];
    const old = n1.manager.get(n2.id) as PeerSession;
    const retry = vi.spyOn(old, 'retry');
    const resync = vi.spyOn(old, 'resync');
    const off = n1.bus.on('peer.connection', () => {
      off();
      n1.manager.retry(n2.id); // deferred: a session is emitting
      n1.manager.resyncAll();
      n1.manager.teardownAll(); // the peer is gone before the microtask runs...
      n1.bus.emit('room.joined', { type: 'room.joined', payload: { roomId: 'room-a', mainRoomId: 'room-a', resumed: false, self: { peerId: n1.id }, peers: [{ peerId: n2.id }], ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']); // ...and back
    });
    old.restartIce();
    n1.factory.current.setIceState('checking');
    await settle();
    const fresh = n1.manager.get(n2.id);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(old);
    expect(retry).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
    await net.drain();
  });

  it('an ICE configuration the browser refuses does not stop the creation of pairs (falls back to the last good one)', async () => {
    const net = new MeshNet();
    const factory = new FakePcFactory('x');
    const bad: RTCConfiguration = { iceServers: [{ urls: ['turn:bad.example'] }] };
    const n1 = net.add(1, { manager: { createPeerConnection: (c) => { if (c === bad) throw new Error('SyntaxError'); return factory.create(c); } } });
    net.join(n1);
    n1.manager.setIceConfiguration(bad);
    const n2 = net.add(2);
    net.join(n2);
    expect(n1.manager.has(n2.id)).toBe(true);
    await net.drain();
    expect(factory.created.length).toBeGreaterThan(0);
    expect(factory.created.every((pc) => pc.configuration !== bad)).toBe(true);
    expect(JSON.stringify(n1.warnings)).toContain('ICE configuration refused');
  });

  it('dispose() detaches every subscription even when assertClosed makes teardown throw', async () => {
    const net = new MeshNet();
    const n1 = net.add(1);
    const n2 = net.add(2, {
      manager: {
        createSession: (options) => {
          const session = new PeerSession(options);
          session.close = () => undefined;
          return session;
        },
      },
    });
    net.join(n1);
    net.join(n2);
    await net.drain();
    expect(() => n2.manager.dispose()).toThrow(/not closed/);
    for (const type of ['room.joined', 'room.peer.joined', 'room.peer.left', 'session.kicked', 'room.exit', 'signaling.state', 'webrtc.offer', 'webrtc.answer', 'webrtc.ice', 'webrtc.restart'] as const) {
      expect(n2.bus.listenerCount(type)).toBe(0);
    }
  });
});

describe('PeerManager: seeded random churn (join/leave/kick/resume/breakout/exit)', () => {
  const rng = (seed: number): (() => number) => {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const joinedPayload = (node: Node, roomId: string, resumed: boolean, peers: string[]): CoreEvents['room.joined'] =>
    ({ type: 'room.joined', payload: { roomId, mainRoomId: roomId, resumed, self: { peerId: node.id }, peers: peers.map((peerId) => ({ peerId })), ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } }) as unknown as CoreEvents['room.joined'];

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])('seed %i: after dispose there is no open PC, timer or listener', async (seed) => {
    const random = rng(seed);
    const net = new MeshNet();
    const count = 4 + Math.floor(random() * 3);
    const nodes = Array.from({ length: count }, (_, i) => net.add(i + 1, { engine: true, pollIntervalMs: 1000 }));
    for (let step = 0; step < 40; step++) {
      const node = nodes[Math.floor(random() * nodes.length)] as Node;
      const others = nodes.filter((o) => o !== node && o.joined);
      const op = Math.floor(random() * 7);
      if (!node.joined) {
        if (op < 5) net.join(node);
      } else if (op === 0) net.leave(node);
      else if (op === 1) {
        node.bus.emit('session.kicked', { type: 'session.kicked', payload: { kind: 'kick', banned: false } } as unknown as CoreEvents['session.kicked']);
        node.joined = false;
        for (const o of others) o.bus.emit('room.peer.left', { type: 'room.peer.left', payload: { peerId: node.id, reason: 'kicked' } } as unknown as CoreEvents['room.peer.left']);
      } else if (op === 2) node.bus.emit('room.joined', joinedPayload(node, 'room-a', true, others.map((o) => o.id)));
      else if (op === 3) {
        for (const o of others) o.bus.emit('room.peer.left', { type: 'room.peer.left', payload: { peerId: node.id, reason: 'moved' } } as unknown as CoreEvents['room.peer.left']);
        node.bus.emit('room.joined', joinedPayload(node, 'room-b', false, []));
        node.joined = false;
      } else if (op === 4) net.connectAll();
      else if (op === 5) node.manager.retry(others[0]?.id ?? 'none');
      else net.clock.advance(Math.floor(random() * 40_000));
      if (random() < 0.6) await net.drain();
    }
    await net.drain();
    for (const n of nodes) {
      n.engine?.dispose();
      expect(n.manager.openPeerConnections).toBe(0);
      for (const pc of n.factory.created) {
        expect(pc.connectionState).toBe('closed');
        expect(pc.listenerCount()).toBe(0);
      }
      expect(n.bus.listenerCount()).toBeLessThanOrEqual(3); // the test's own event recorders
    }
    await net.drain();
    expect(net.clock.pending).toBe(0);
  });
});

describe('PeerManager: stats port (P4-T19)', () => {
  it('reads the connection of the CURRENT generation and reports closed once the peer is gone', async () => {
    const { nodes } = await mesh(2);
    const [a, b] = nodes as [Node, Node];
    const port = a.manager.statsPortOf(b.id);
    expect(port.connectionState).toBe('connected');
    const first = a.factory.created[a.factory.created.length - 1];
    await expect(port.getStats()).resolves.toBeDefined();
    a.manager.destroy(b.id);
    expect(first?.connectionState).toBe('closed');
    expect(port.connectionState).toBe('closed'); // the monitor stops sampling a peer that left
    await expect(port.getStats()).rejects.toThrow('no connection');
  });

  it('is `new` for a peer whose first connection does not exist yet', () => {
    const net = new MeshNet();
    const n = net.add(1);
    expect(n.manager.statsPortOf(idOf(9)).connectionState).toBe('closed'); // unknown peer
  });
});

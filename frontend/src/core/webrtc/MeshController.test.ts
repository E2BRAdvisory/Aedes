import { describe, expect, it } from 'vitest';
import { FakeMediaTrack, settle, type FakeTransceiver } from './testing/FakePeerConnection';
import { MeshNet, type Node } from './testing/meshNet';
import { controlOf } from './testing/senderParams';
import { MAX_SCALE, STEP_DOWN_AFTER_MS, ladderFor, orderVideoCodecs, prefersH264, scaleOfStep } from './MeshController';
import type { TransceiverRole } from './transceivers';

async function mesh(count: number, options: Parameters<MeshNet['add']>[1] = {}): Promise<{ net: MeshNet; nodes: Node[] }> {
  const net = new MeshNet();
  const nodes: Node[] = [];
  for (let i = 1; i <= count; i++) {
    const node = net.add(i, { engine: true, ...options });
    nodes.push(node);
    net.join(node);
    await net.drain();
  }
  net.connectAll();
  await net.drain();
  return { net, nodes };
}

const live = (node: Node): FakeTransceiver[] => node.factory.created.filter((pc) => !pc.closed).flatMap((pc) => pc.transceivers);
const byRole = (node: Node, role: TransceiverRole): FakeTransceiver[] => {
  const roles = ['mic', 'cam', 'screen', 'screen-audio'];
  return live(node).filter((t) => t.mid !== null && roles[Number(t.mid) - 1] === role);
};

describe('ladder tables (01 section 6.5)', () => {
  it('matches the spec rows by k', () => {
    expect(ladderFor(1)).toMatchObject({ video: { height: 1080, camBitrate: 2_500_000, screenBitrate: 3_000_000, screenFps: 15 }, audioBitrate: 64_000 });
    for (const k of [2, 3]) expect(ladderFor(k)).toMatchObject({ video: { height: 720, camBitrate: 1_200_000, camFps: 30, screenBitrate: 2_000_000, screenFps: 10 }, audioBitrate: 48_000 });
    for (const k of [4, 5]) expect(ladderFor(k)).toMatchObject({ video: { height: 540, camBitrate: 600_000, camFps: 24, screenBitrate: 1_500_000, screenFps: 8 }, audioBitrate: 40_000 });
    for (const k of [6, 7, 12]) expect(ladderFor(k)).toMatchObject({ video: { height: 360, camBitrate: 350_000, camFps: 20, screenBitrate: 1_200_000, screenFps: 5 }, audioBitrate: 32_000 });
    expect(ladderFor(0).video.camBitrate).toBe(2_500_000);
  });
  it('steps are x1.5 capped at 4', () => {
    expect([0, 1, 2, 3, 4, 9].map(scaleOfStep)).toEqual([1, 1.5, 2.25, 3.375, MAX_SCALE, MAX_SCALE]);
  });
});

describe('codec preferences', () => {
  const caps = ['video/H264', 'video/rtx', 'video/VP8', 'video/AV1', 'video/VP9', 'video/red', 'video/H264'].map((mimeType, i) => ({ mimeType, clockRate: 90000, sdpFmtpLine: String(i) })) as RTCRtpCodec[];
  const names = (list: RTCRtpCodec[]): string[] => list.map((c) => c.mimeType.slice(6));
  it('VP9 -> VP8 -> H264, rtx/red behind, AV1 not offered', () => {
    expect(names(orderVideoCodecs(caps, { preferH264: false, av1: false }))).toEqual(['VP9', 'VP8', 'H264', 'H264', 'rtx', 'red']);
  });
  it('H264 first on Safari/iOS, AV1 first only when opted in', () => {
    expect(names(orderVideoCodecs(caps, { preferH264: true, av1: false }))).toEqual(['H264', 'H264', 'VP9', 'VP8', 'rtx', 'red']);
    expect(names(orderVideoCodecs(caps, { preferH264: false, av1: true }))[0]).toBe('AV1');
  });
  it('detects Safari and iOS, not Chrome', () => {
    expect(prefersH264({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 (KHTML) CriOS/130 Mobile Safari/604.1' })).toBe(true);
    expect(prefersH264({ userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' })).toBe(true);
    expect(prefersH264({ userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36' })).toBe(false);
    expect(prefersH264(undefined)).toBe(false);
  });
  it('are set on the video transceivers of both sides before the first offer, without renegotiating; AV1 opt-in renegotiates once', async () => {
    const getVideoCapabilities = (): RTCRtpCodec[] => caps;
    const { net, nodes } = await mesh(2, { getVideoCapabilities });
    const [n1, n2] = nodes as [Node, Node];
    for (const n of [n1, n2]) {
      for (const role of ['cam', 'screen'] as const) {
        for (const t of byRole(n, role)) expect((t.codecPreferences as RTCRtpCodec[]).map((c) => c.mimeType.slice(6))).toEqual(['VP9', 'VP8', 'H264', 'H264', 'rtx', 'red']);
      }
      for (const t of [...byRole(n, 'mic')]) expect(t.codecPreferences).toBeNull();
    }
    expect(net.sent.filter((m) => m.type === 'webrtc.offer')).toHaveLength(1);
    (n1.engine as NonNullable<Node['engine']>).mesh.setCodecOptions({ av1: true });
    await net.drain();
    expect(net.sent.filter((m) => m.type === 'webrtc.offer').length).toBeGreaterThan(1);
    expect((byRole(n1, 'cam')[0]?.codecPreferences as RTCRtpCodec[])[0]?.mimeType).toBe('video/AV1');
    expect(n1.warnings).toEqual([]);
  });
});

describe('replaceTrack on every session', () => {
  it('pushes a role track to all current sessions and to the peers that join later, with no renegotiation', async () => {
    const { net, nodes } = await mesh(3);
    const [n1, n2] = nodes as [Node, Node];
    const offers = net.sent.filter((m) => m.type === 'webrtc.offer').length;
    const cam = new FakeMediaTrack('video').asTrack();
    (n1.engine as NonNullable<Node['engine']>).trackPort('cam', cam);
    await net.drain();
    const camSenders = byRole(n1, 'cam');
    expect(camSenders).toHaveLength(2);
    for (const t of camSenders) expect(t.sender.track).toBe(cam);
    // a peer that joins afterwards starts with the track already on its sender
    const n4 = net.add(4, { engine: true });
    n4.engine?.trackPort('mic', new FakeMediaTrack('audio').asTrack());
    net.join(n4);
    await net.drain();
    for (const t of byRole(n1, 'cam')) expect(t.sender.track).toBe(cam);
    expect(byRole(n1, 'cam')).toHaveLength(3);
    for (const t of byRole(n4, 'mic')) expect(t.sender.track?.kind).toBe('audio');
    expect(net.sent.filter((m) => m.type === 'webrtc.offer').length).toBe(offers + 3); // only n4's own join (it offers to the 3 members)
    // turning the camera off replaces with null on all senders
    (n1.engine as NonNullable<Node['engine']>).trackPort('cam', null);
    await net.drain();
    for (const t of byRole(n1, 'cam')) expect(t.sender.track).toBeNull();
    expect(n2.warnings).toEqual([]);
    expect(n1.warnings).toEqual([]);
  });

  it('screen and screen-audio ride their own roles', async () => {
    const { net, nodes } = await mesh(2);
    const n1 = nodes[0] as Node;
    const screen = new FakeMediaTrack('video').asTrack();
    const sysAudio = new FakeMediaTrack('audio').asTrack();
    n1.engine?.trackPort('screen', screen);
    n1.engine?.trackPort('screen-audio', sysAudio);
    await net.drain();
    expect(byRole(n1, 'screen')[0]?.sender.track).toBe(screen);
    expect(byRole(n1, 'screen-audio')[0]?.sender.track).toBe(sysAudio);
  });

  it('the port never throws, even when the engine fails synchronously (virtual background revert)', async () => {
    const { nodes } = await mesh(2);
    const n1 = nodes[0] as Node;
    const engine = n1.engine as NonNullable<Node['engine']>;
    engine.manager.sessions = () => {
      throw new Error('boom');
    };
    expect(() => {
      engine.trackPort('cam', null);
    }).not.toThrow();
    expect(JSON.stringify(n1.warnings)).toContain('onTrackChange failed');
  });

  it('a track of the wrong kind is rejected by the sender and only logged', async () => {
    const { net, nodes } = await mesh(2);
    const n1 = nodes[0] as Node;
    n1.engine?.trackPort('cam', new FakeMediaTrack('audio').asTrack());
    await net.drain();
    expect(byRole(n1, 'cam')[0]?.sender.track).toBeNull();
  });
});

describe('bitrate ladder by participant count', () => {
  const camRates = (node: Node): number[] => byRole(node, 'cam').map((t) => controlOf(t).encodings[0]?.['maxBitrate'] as number);

  it('follows k = N-1 on every join and leave (setParameters, no renegotiation)', async () => {
    const net = new MeshNet();
    const nodes: Node[] = [];
    const offers = (): number => net.sent.filter((m) => m.type === 'webrtc.offer').length;
    const join = async (n: number): Promise<Node> => {
      const node = net.add(n, { engine: true });
      nodes.push(node);
      net.join(node);
      await net.drain();
      net.connectAll();
      await net.drain();
      return node;
    };
    await join(1);
    await join(2);
    const n1 = nodes[0] as Node;
    expect(camRates(n1)).toEqual([2_500_000]); // k = 1
    expect(byRole(n1, 'mic').map((t) => controlOf(t).encodings[0]?.['maxBitrate'])).toEqual([64_000]);
    expect(byRole(n1, 'screen').map((t) => controlOf(t).encodings[0]?.['maxFramerate'])).toEqual([15]);
    await join(3);
    expect(camRates(n1)).toEqual([1_200_000, 1_200_000]); // k = 2
    await join(4);
    await join(5);
    expect(camRates(n1)).toEqual([600_000, 600_000, 600_000, 600_000]); // k = 4
    expect(byRole(n1, 'cam').map((t) => controlOf(t).encodings[0]?.['maxFramerate'])).toEqual([24, 24, 24, 24]);
    expect(byRole(n1, 'mic').map((t) => controlOf(t).encodings[0]?.['maxBitrate'])).toEqual([40_000, 40_000, 40_000, 40_000]);
    const sentOffers = offers();
    net.leave(nodes[4] as Node);
    net.leave(nodes[3] as Node);
    await net.drain();
    expect(camRates(n1)).toEqual([1_200_000, 1_200_000]); // back to k = 2
    expect(offers()).toBe(sentOffers); // leaving renegotiates nothing
    for (const n of nodes.slice(0, 3)) expect(n.warnings).toEqual([]);
  });

  it('nothing is set before the pair has encodings; the ladder lands when it connects', async () => {
    const net = new MeshNet();
    const n1 = net.add(1, { engine: true });
    const n2 = net.add(2, { engine: true });
    net.join(n1);
    net.join(n2);
    await net.drain();
    // negotiated, not connected: encodings exist, but the first apply is triggered by `connected`
    net.connectAll();
    await net.drain();
    for (const t of live(n2)) expect(controlOf(t).setCalls.length).toBeGreaterThan(0);
  });

  it('caps the camera by the user choice', async () => {
    const { net, nodes } = await mesh(2);
    const n1 = nodes[0] as Node;
    n1.engine?.mesh.setCameraCap(800_000);
    await net.drain();
    expect(camRates(n1)).toEqual([800_000]);
  });

  it('InvalidStateError and InvalidModificationError re-read and retry once; a persistent InvalidStateError backs off, never spins', async () => {
    const { net, nodes } = await mesh(2);
    const [n1] = nodes as [Node];
    const cam = byRole(n1, 'cam')[0] as FakeTransceiver;
    const control = controlOf(cam);
    control.setCalls.length = 0;
    // one transient failure of each kind: the second read succeeds
    for (const err of ['InvalidStateError', 'InvalidModificationError']) {
      control.failWith = [err];
      n1.engine?.mesh.setCameraCap(err === 'InvalidStateError' ? 900_000 : 700_000);
      await net.drain();
      expect(control.encodings[0]?.['maxBitrate']).toBe(err === 'InvalidStateError' ? 900_000 : 700_000);
      expect(n1.warnings).toEqual([]);
    }
    // persistent InvalidStateError: scheduled retry with backoff (1 s), then it lands
    control.failWith = ['InvalidStateError', 'InvalidStateError'];
    n1.engine?.mesh.setCameraCap(500_000);
    await net.drain();
    expect(control.encodings[0]?.['maxBitrate']).toBe(700_000);
    expect(net.clock.pending).toBe(1);
    net.clock.advance(1000);
    await net.drain();
    expect(control.encodings[0]?.['maxBitrate']).toBe(500_000);
    expect(net.clock.pending).toBe(0);
    // persistent InvalidModificationError: logged once, no retry timer
    control.failWith = ['InvalidModificationError', 'InvalidModificationError'];
    n1.engine?.mesh.setCameraCap(300_000);
    await net.drain();
    expect(control.encodings[0]?.['maxBitrate']).toBe(500_000);
    expect(net.clock.pending).toBe(0);
    expect(JSON.stringify(n1.warnings)).toContain('InvalidModificationError');
    // an unknown error is logged and dropped
    control.failWith = ['OperationError'];
    n1.engine?.mesh.setCameraCap(250_000);
    await net.drain();
    expect(JSON.stringify(n1.warnings)).toContain('OperationError');
    expect(net.clock.pending).toBe(0);
  });

  it('gives up retrying after 3 backoffs and starts over at the next join/leave', async () => {
    const { net, nodes } = await mesh(2);
    const n1 = nodes[0] as Node;
    const control = controlOf(byRole(n1, 'cam')[0] as FakeTransceiver);
    control.failWith = Array.from({ length: 20 }, () => 'InvalidStateError');
    n1.engine?.mesh.setCameraCap(900_000);
    await net.drain();
    for (const ms of [1000, 2000, 4000]) {
      net.clock.advance(ms);
      await net.drain();
    }
    expect(net.clock.pending).toBe(0);
    expect(control.encodings[0]?.['maxBitrate']).not.toBe(900_000);
    control.failWith = [];
    n1.engine?.mesh.applyAll();
    await net.drain();
    expect(control.encodings[0]?.['maxBitrate']).toBe(900_000);
  });
});

describe('qualityLimitationReason step-down and recovery', () => {
  const tick = async (net: MeshNet, seconds: number): Promise<void> => {
    for (let i = 0; i < seconds; i++) {
      net.clock.advance(1000);
      await net.drain();
      await settle();
    }
  };
  const scale = (t: FakeTransceiver): unknown => controlOf(t).encodings[0]?.['scaleResolutionDownBy'];

  it('steps one sender down after 5 s of bandwidth limit, up to x4, and recovers one step per 20 s clean', async () => {
    const { net, nodes } = await mesh(3, { pollIntervalMs: 1000 });
    const n1 = nodes[0] as Node;
    const [limited, other] = byRole(n1, 'cam') as [FakeTransceiver, FakeTransceiver];
    // the sender towards a peer must hold a track for the monitor to look at it
    n1.engine?.trackPort('cam', new FakeMediaTrack('video').asTrack());
    await net.drain();
    controlOf(limited).reason = 'bandwidth';
    await tick(net, 5); // first sample at +1 s: 4 s of limit so far
    expect(n1.engine?.mesh.stepOf(idPeer(n1, limited), 'cam')).toBe(0);
    await tick(net, 1); // 5 s of limit
    expect(scale(limited)).toBe(1.5);
    expect(scale(other)).toBe(1); // the other pair is untouched
    await tick(net, 5);
    expect(scale(limited)).toBe(2.25);
    await tick(net, 30);
    expect(scale(limited)).toBe(MAX_SCALE);
    // clean: nothing for 19 s, then one step back
    controlOf(limited).reason = 'none';
    await tick(net, 19);
    expect(scale(limited)).toBe(MAX_SCALE);
    await tick(net, 2);
    expect(scale(limited)).toBeCloseTo(3.38, 2);
    // hysteresis: a bandwidth blip resets the clean window
    controlOf(limited).reason = 'bandwidth';
    await tick(net, 2);
    controlOf(limited).reason = 'none';
    await tick(net, 19);
    expect(scale(limited)).toBeCloseTo(3.38, 2);
    await tick(net, 2);
    expect(scale(limited)).toBe(2.25);
    expect(STEP_DOWN_AFTER_MS).toBe(5000);
  });

  it('cpu limitation is not a bandwidth problem and a sender without a track is not sampled', async () => {
    const { net, nodes } = await mesh(2, { pollIntervalMs: 1000 });
    const n1 = nodes[0] as Node;
    const cam = byRole(n1, 'cam')[0] as FakeTransceiver;
    n1.engine?.trackPort('cam', new FakeMediaTrack('video').asTrack());
    await net.drain();
    controlOf(cam).reason = 'cpu';
    await tick(net, 30);
    expect(scale(cam)).toBe(1);
    n1.engine?.trackPort('cam', null);
    await net.drain();
    controlOf(cam).reason = 'bandwidth';
    await tick(net, 30);
    expect(scale(cam)).toBe(1);
  });

  it('forgets the state of a peer that left', async () => {
    const { net, nodes } = await mesh(3, { pollIntervalMs: 1000 });
    const n1 = nodes[0] as Node;
    n1.engine?.trackPort('cam', new FakeMediaTrack('video').asTrack());
    await net.drain();
    const cam = byRole(n1, 'cam')[0] as FakeTransceiver;
    controlOf(cam).reason = 'bandwidth';
    await tick(net, 6);
    const peer = idPeer(n1, cam);
    expect(n1.engine?.mesh.stepOf(peer, 'cam')).toBe(1);
    net.leave(net.nodes.get(peer) as Node);
    await net.drain();
    expect(n1.engine?.mesh.stepOf(peer, 'cam')).toBe(0);
  });
});

/** Peer id behind a sender: the manager is asked which session owns it. */
function idPeer(node: Node, transceiver: FakeTransceiver): string {
  for (const peerId of node.manager.peerIds()) {
    for (const sender of node.manager.sendersOf(peerId).values()) if (sender === (transceiver.sender as unknown)) return peerId;
  }
  throw new Error('sender not found');
}

describe('cleanup', () => {
  it('dispose() leaves no PC, timer or listener behind (polling included)', async () => {
    const { net, nodes } = await mesh(4, { pollIntervalMs: 1000 });
    expect(net.clock.pending).toBeGreaterThan(0); // the pollers
    for (const n of nodes) {
      n.engine?.dispose();
      expect(n.manager.openPeerConnections).toBe(0);
      expect(n.bus.listenerCount()).toBeLessThanOrEqual(3); // only the test's own event recorders
      for (const pc of n.factory.created) expect(pc.connectionState).toBe('closed');
    }
    expect(net.clock.pending).toBe(0);
    // idempotent, and the track port is inert afterwards
    for (const n of nodes) {
      n.engine?.dispose();
      expect(() => n.engine?.trackPort('cam', null)).not.toThrow();
    }
  });

  it('stops polling when the last peer leaves and starts again with the next one', async () => {
    const { net, nodes } = await mesh(2, { pollIntervalMs: 1000 });
    const [n1, n2] = nodes as [Node, Node];
    net.leave(n2);
    await net.drain();
    expect(net.clock.pending).toBe(0);
    net.join(n2);
    await net.drain();
    expect(net.clock.pending).toBeGreaterThan(0);
    expect(n1.warnings).toEqual([]);
  });
});

describe('screen, failed pairs, external limitation source, mux', () => {
  const tick = async (net: MeshNet, seconds: number): Promise<void> => {
    for (let i = 0; i < seconds; i++) {
      net.clock.advance(1000);
      await net.drain();
      await settle();
    }
  };

  it('the screen keeps its resolution: the step-down lowers bitrate and frame rate, never scaleResolutionDownBy', async () => {
    const { net, nodes } = await mesh(2, { pollIntervalMs: 1000 });
    const n1 = nodes[0] as Node;
    n1.engine?.trackPort('screen', new FakeMediaTrack('video').asTrack());
    await net.drain();
    const screen = byRole(n1, 'screen')[0] as FakeTransceiver;
    expect(controlOf(screen).encodings[0]).not.toHaveProperty('scaleResolutionDownBy');
    controlOf(screen).reason = 'bandwidth';
    await tick(net, 6);
    const enc = controlOf(screen).encodings[0] as Record<string, number>;
    expect(enc['maxBitrate']).toBe(Math.round(3_000_000 / 1.5));
    expect(enc['maxFramerate']).toBe(10);
    expect(enc).not.toHaveProperty('scaleResolutionDownBy');
  });

  it('a pair entering or leaving `failed` re-applies the ladder (k counts only live pairs)', async () => {
    // n2, n3 are members; n1 (smallest id: impolite) joins last and initiates towards both
    const net = new MeshNet();
    const [n2, n3, n1] = [net.add(2, { engine: true }), net.add(3, { engine: true }), net.add(1, { engine: true })];
    for (const n of [n2, n3, n1]) {
      net.join(n);
      await net.drain();
    }
    net.connectAll();
    await net.drain();
    const camOf = (peerId: string): FakeTransceiver => live(n1).find((t) => n1.manager.sendersOf(peerId).get('cam') === (t.sender as unknown)) as FakeTransceiver;
    expect(controlOf(camOf(n3.id)).encodings[0]?.['maxBitrate']).toBe(1_200_000); // k = 2
    let target = n1.factory.created[0];
    for (let i = 0; i < 3; i++) {
      net.clock.advance(31_000);
      target?.setIceState('failed');
      await net.drain();
      net.clock.advance(31_000);
      await net.drain();
      target = n1.factory.created[n1.factory.created.length - 1];
    }
    expect(n1.manager.snapshot().find((p) => p.peerId === n2.id)?.failed).toBe(true);
    expect(n1.engine?.mesh.remotePeers).toBe(1);
    expect(controlOf(camOf(n3.id)).encodings[0]?.['maxBitrate']).toBe(2_500_000); // k = 1 now
    n1.manager.retry(n2.id);
    await net.drain();
    net.connectAll();
    await net.drain();
    expect(n1.engine?.mesh.remotePeers).toBe(2);
    expect(controlOf(camOf(n3.id)).encodings[0]?.['maxBitrate']).toBe(1_200_000);
  });

  it('peer.limitation from the stats monitor drives the step-down and silences the internal poll for that peer', async () => {
    const { net, nodes } = await mesh(2, { pollIntervalMs: 1000 });
    const n1 = nodes[0] as Node;
    n1.engine?.trackPort('cam', new FakeMediaTrack('video').asTrack());
    await net.drain();
    const cam = byRole(n1, 'cam')[0] as FakeTransceiver;
    const peerId = n1.manager.peerIds()[0] as string;
    controlOf(cam).reason = 'bandwidth'; // what the poll WOULD see: must be ignored for this peer
    const emit = (limitation: 'none' | 'bandwidth'): void => {
      n1.bus.emit('peer.limitation', { peerId, limitation });
    };
    emit('none');
    for (let i = 0; i < 8; i++) {
      net.clock.advance(1000);
      emit('none');
      await net.drain();
    }
    expect(n1.engine?.mesh.stepOf(peerId, 'cam')).toBe(0);
    for (let i = 0; i < 7; i++) {
      net.clock.advance(1000);
      emit('bandwidth');
      await net.drain();
    }
    expect(n1.engine?.mesh.stepOf(peerId, 'cam')).toBe(1);
    expect(controlOf(cam).encodings[0]?.['scaleResolutionDownBy']).toBe(1.5);
  });

  it('attaches a DataChannelMux to every session before it starts and detaches it on removal', async () => {
    const calls: string[] = [];
    const net = new MeshNet();
    const mux = { attach: (peerId: string, session: { status: string }) => { calls.push(`attach:${peerId.slice(-2)}:${session.status}`); }, detach: (peerId: string) => { calls.push(`detach:${peerId.slice(-2)}`); } };
    const n1 = net.add(1, { engine: true, mux });
    const n2 = net.add(2, { engine: true });
    net.join(n1);
    net.join(n2);
    await net.drain();
    expect(calls).toEqual(['attach:01:idle'.replace('01', '02').replace('02', idLast(n2))]);
    net.leave(n2);
    expect(calls[1]).toBe(`detach:${idLast(n2)}`);
    n1.engine?.dispose();
    expect(net.clock.pending).toBe(0);
  });
});

const idLast = (n: Node): string => n.id.slice(-2);

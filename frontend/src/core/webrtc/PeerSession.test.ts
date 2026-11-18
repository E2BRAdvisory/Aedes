import { describe, expect, it } from 'vitest';
import { isPolite, selectedPathFromStats, type WebRtcInbound } from './PeerSession';
import { FakeMediaTrack, makeStats, settle, type FakeDataChannel, type FakeMediaStream, type FakePeerConnection } from './testing/FakePeerConnection';
import { ID_A, ID_B, makePair, type Pair } from './testing/harness';
import { parseRoleMap } from './transceivers';

const inbound = (type: string, senderId: string, payload: Record<string, unknown>): WebRtcInbound => ({ type, senderId, payload }) as unknown as WebRtcInbound;
const pcOf = (pair: Pair, side: 'a' | 'b'): FakePeerConnection => pair[side].factory.current;
const failIce = async (pair: Pair, side: 'a' | 'b'): Promise<void> => {
  pcOf(pair, side).setIceState('failed');
  await pair.link.drain();
};
const recoverIce = (pair: Pair, side: 'a' | 'b'): void => {
  pcOf(pair, side).setIceState('checking');
};
const channelsOf = (pc: FakePeerConnection): FakeDataChannel[] => pc.channels;

describe('politeness and the first negotiation', () => {
  it('the lexicographically greater peerId is polite', () => {
    expect(isPolite(ID_B, ID_A)).toBe(true);
    expect(isPolite(ID_A, ID_B)).toBe(false);
    const pair = makePair();
    expect(pair.a.session.polite).toBe(false);
    expect(pair.b.session.polite).toBe(true);
  });

  it('the initiator pre-creates 4 sendrecv transceivers and both negotiated channels; the responder never offers first', async () => {
    const pair = makePair({ aTracks: { mic: 'audio' }, bTracks: { cam: 'video' } });
    await pair.connect();
    const pa = pcOf(pair, 'a');
    const pb = pcOf(pair, 'b');
    expect(pa.transceivers.map((t) => t.kind)).toEqual(['audio', 'video', 'video', 'audio']);
    expect(pa.transceivers.every((t) => t.direction === 'sendrecv')).toBe(true);
    // mids are known after the first local description; the role map is the same on both sides and stable
    const expected = { '1': 'mic', '2': 'cam', '3': 'screen', '4': 'screen-audio' };
    expect(pair.a.session.roleMap()).toEqual(expected);
    expect(pair.b.session.roleMap()).toEqual(expected);
    expect(pair.sent(ID_A, 'webrtc.offer')).toHaveLength(1);
    expect(pair.sent(ID_B, 'webrtc.answer')).toHaveLength(1);
    expect(pair.sent(ID_B, 'webrtc.offer')).toHaveLength(0);
    expect(pb.negotiationNeededEvents).toBe(0);
    expect(pb.offersCreated).toHaveLength(0);
    expect(pa.signalingState).toBe('stable');
    expect(pb.signalingState).toBe('stable');
    expect(pb.transceivers.every((t) => t.direction === 'sendrecv')).toBe(true);
    expect(pa.errors).toEqual([]);
    expect(pb.errors).toEqual([]);
    expect(pair.warnings).toEqual([]);
    // the offer carries the full map and gen 1
    expect(pair.sent(ID_A, 'webrtc.offer')[0]?.payload).toMatchObject({ gen: 1, transceivers: expected });
  });

  it('negotiated DataChannels: reliable-collab id 0 and file-transfer id 1, binary as arraybuffer, on both sides', async () => {
    const pair = makePair();
    const seen: string[] = [];
    pair.b.session.on('channel', (e) => seen.push(`${e.kind}:${String(e.channel.id)}:${e.channel.label}`));
    await pair.connect();
    for (const side of ['a', 'b'] as const) {
      const channels = channelsOf(pcOf(pair, side));
      expect(channels.map((c) => [c.label, c.id, c.init.negotiated, c.init.ordered, c.binaryType])).toEqual([
        ['reliable-collab', 0, true, true, 'arraybuffer'],
        ['file-transfer', 1, true, true, 'arraybuffer'],
      ]);
    }
    expect(pair.b.session.channels.collab).toBeDefined();
    expect(seen).toEqual(['collab:0:reliable-collab', 'file:1:file-transfer']);
  });

  it('the responder binds its local tracks by the offer map and the initiator sees the remote tracks by mid', async () => {
    const pair = makePair({ aTracks: { mic: 'audio' }, bTracks: { mic: 'audio', cam: 'video' } });
    await pair.connect();
    const pb = pcOf(pair, 'b');
    expect(pb.transceivers.find((t) => t.mid === '1')?.sender.track).toBe(pair.b.tracks.get('mic')?.asTrack());
    expect(pb.transceivers.find((t) => t.mid === '2')?.sender.track).toBe(pair.b.tracks.get('cam')?.asTrack());
    expect(pb.transceivers.find((t) => t.mid === '3')?.sender.track).toBeNull();
    // remote streams, labelled by role through the mid map (screen-audio joins the screen stream)
    const streamsOf = (side: 'a' | 'b') => pair[side].events.filter((e) => e.type === 'peer.stream').map((e) => e.payload as { role: string; stream: FakeMediaStream | null });
    for (const side of ['a', 'b'] as const) {
      expect(streamsOf(side).map((e) => e.role).sort()).toEqual(['cam', 'mic', 'screen']);
      const screen = streamsOf(side).find((e) => e.role === 'screen')?.stream;
      expect(screen?.getTracks()).toHaveLength(2);
    }
    expect(pair.warnings).toEqual([]);
  });

  it('ignores a message whose sender is not the remote peer', async () => {
    const pair = makePair();
    pair.b.session.start();
    pair.b.session.handleSignal(inbound('webrtc.offer', '0190cccc-0000-7000-8000-000000000003', { gen: 1, sdp: 'v=0\r\n', transceivers: {} }));
    await settle();
    expect(pair.b.session.status).toBe('awaiting-offer');
    expect(pcOf(pair, 'b').remoteDescription).toBeNull();
  });

  it('drops an offer with a malformed transceiver map and logs the pair state', async () => {
    const pair = makePair();
    pair.b.session.start();
    pair.b.session.handleSignal(inbound('webrtc.offer', ID_A, { gen: 1, sdp: 'v=0\r\n', transceivers: { '1': 'mic', '2': 'mic' } }));
    await settle();
    expect(pcOf(pair, 'b').remoteDescription).toBeNull();
    expect(pair.warnings).toHaveLength(1);
    expect(pair.warnings[0]?.[1]).toMatchObject({ peerId: ID_A, gen: 1, signalingState: 'stable', iceConnectionState: 'new' });
    expect(JSON.stringify(pair.warnings)).not.toContain('v=0');
  });
});

describe('replaceTrack without renegotiation', () => {
  it('screen share start/stop only swaps tracks: no negotiationneeded, no new offer; null is idempotent', async () => {
    const pair = makePair();
    await pair.connect();
    const pa = pcOf(pair, 'a');
    const events = pa.negotiationNeededEvents;
    const offers = pair.sent(ID_A, 'webrtc.offer').length;
    const video = new FakeMediaTrack('video');
    const audio = new FakeMediaTrack('audio');
    await pair.a.session.setLocalTrack('screen', video.asTrack());
    await pair.a.session.setLocalTrack('screen-audio', audio.asTrack());
    expect(pa.transceivers[2]?.sender.track).toBe(video.asTrack());
    expect(pa.transceivers[3]?.sender.track).toBe(audio.asTrack());
    await pair.a.session.setLocalTrack('screen', null);
    await pair.a.session.setLocalTrack('screen-audio', null);
    await pair.a.session.setLocalTrack('screen-audio', null); // repeated: no second replaceTrack
    expect(pa.transceivers[3]?.sender.replaced).toEqual([audio.asTrack(), null]);
    await pair.link.drain();
    expect(pa.negotiationNeededEvents).toBe(events);
    expect(pair.sent(ID_A, 'webrtc.offer')).toHaveLength(offers);
    expect(pair.warnings).toEqual([]);
    // the session never stops local tracks: they belong to LocalMedia
    expect(video.stopCalls + audio.stopCalls).toBe(0);
  });

  it('the responder keeps a track set before the first offer and applies it when it binds', async () => {
    const pair = makePair();
    pair.b.session.start();
    const cam = new FakeMediaTrack('video');
    await pair.b.session.setLocalTrack('cam', cam.asTrack());
    pair.a.session.start();
    await pair.link.drain();
    expect(pcOf(pair, 'b').transceivers.find((t) => t.mid === '2')?.sender.track).toBe(cam.asTrack());
    expect(pcOf(pair, 'b').negotiationNeededEvents).toBe(0);
  });

  it('a track of the wrong kind for a role is refused and logged', async () => {
    const pair = makePair();
    await pair.connect();
    await pair.a.session.setLocalTrack('cam', new FakeMediaTrack('audio').asTrack());
    expect(pcOf(pair, 'a').transceivers[1]?.sender.track).toBeNull();
    expect(pair.warnings).toHaveLength(1);
  });
});

describe('glare', () => {
  it('both sides change codec preference at once: the polite side rolls back, one offer survives, both end stable', async () => {
    const pair = makePair();
    await pair.connect();
    const before = { a: pair.sent(ID_A, 'webrtc.offer').length, b: pair.sent(ID_B, 'webrtc.offer').length };
    pair.a.session.changeCodecs([]);
    pair.b.session.changeCodecs([]);
    await settle();
    expect(pcOf(pair, 'a').signalingState).toBe('have-local-offer');
    expect(pcOf(pair, 'b').signalingState).toBe('have-local-offer');
    await pair.link.drain();
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    // A (impolite) offered once; B's first offer was ignored by A, B rolled back and re-offered after answering
    expect(pair.sent(ID_A, 'webrtc.offer')).toHaveLength(before.a + 1);
    expect(pair.sent(ID_B, 'webrtc.offer')).toHaveLength(before.b + 2);
    expect(pair.a.session.snapshot().pendingLocalChange).toBe(false);
    expect(pair.b.session.snapshot().pendingLocalChange).toBe(false);
    expect(pcOf(pair, 'a').errors).toEqual([]);
    expect(pcOf(pair, 'b').errors).toEqual([]);
    expect(pair.warnings).toEqual([]);
  });

  it('impolite ICE restart concurrent with a polite codec change (02 section 8.8)', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('connected');
    pcOf(pair, 'b').setIceState('connected');
    pcOf(pair, 'a').setIceState('failed');
    pair.b.session.changeCodecs([]);
    await pair.link.drain();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
    expect(pcOf(pair, 'b').restartIceCalls).toBe(0);
    expect(pair.sent(ID_A, 'webrtc.offer').some((m) => m.payload['iceRestart'] === true)).toBe(true);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.b.session.snapshot().pendingLocalChange).toBe(false);
    expect(pair.a.session.snapshot().restarting).toBe(false);
    expect(pair.warnings).toEqual([]);
  });

  it('a duplicated answer and a duplicated offer are dropped without an InvalidStateError', async () => {
    const pair = makePair();
    pair.a.session.start();
    pair.b.session.start();
    await settle();
    pair.link.duplicateHead(ID_A); // offer twice
    await pair.link.drain();
    const answer = pair.sent(ID_B, 'webrtc.answer')[0];
    expect(answer).toBeDefined();
    pair.a.session.handleSignal(answer as unknown as WebRtcInbound);
    await settle();
    expect(pcOf(pair, 'a').errors).toEqual([]);
    expect(pcOf(pair, 'b').errors).toEqual([]);
    expect(pair.sent(ID_B, 'webrtc.answer')).toHaveLength(1);
  });
});

describe('ICE candidates', () => {
  it('candidates that arrive before the remote description are queued and flushed in order', async () => {
    const pair = makePair();
    pair.a.session.start();
    pair.b.session.start();
    pcOf(pair, 'a').emitCandidate('candidate:1');
    pcOf(pair, 'a').emitCandidate('candidate:2');
    await settle();
    // the candidates were sent before the offer: they reach B first
    pair.link.deliverOne(ID_A);
    pair.link.deliverOne(ID_A);
    await settle();
    expect(pair.b.session.snapshot().pendingCandidates).toBe(2);
    expect(pcOf(pair, 'b').candidates).toHaveLength(0);
    await pair.link.drain();
    expect(pair.b.session.snapshot().pendingCandidates).toBe(0);
    expect(pcOf(pair, 'b').candidates.map((c) => c?.candidate)).toEqual(['candidate:1', 'candidate:2']);
    expect(pcOf(pair, 'b').errors).toEqual([]);
  });

  it('the queue holds 200 candidates, FIFO: the oldest are dropped', async () => {
    const pair = makePair();
    pair.b.session.start();
    for (let i = 0; i < 250; i++) pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen: 1, candidate: `candidate:${String(i)}` }));
    await settle(3000);
    expect(pair.b.session.snapshot().pendingCandidates).toBe(200);
    pair.a.session.start();
    await pair.link.drain();
    await settle(3000);
    const flushed = pcOf(pair, 'b').candidates.map((c) => c?.candidate);
    expect(flushed).toHaveLength(200);
    expect(flushed[0]).toBe('candidate:50');
    expect(flushed[199]).toBe('candidate:249');
  });

  it('a candidate that fails to apply is logged, unless it belongs to an offer we ignored; end-of-candidates is null', async () => {
    const pair = makePair();
    await pair.connect();
    const pa = pcOf(pair, 'a');
    pa.failCandidates = true;
    pair.a.session.handleSignal(inbound('webrtc.ice', ID_B, { gen: 1, candidate: 'candidate:late' }));
    await settle();
    expect(pair.warnings).toHaveLength(1); // not ignoring anything: a real error
    pair.warnings.length = 0;
    pair.a.session.changeCodecs([]);
    pair.b.session.changeCodecs([]);
    await settle();
    pair.link.deliverOne(ID_B); // B's colliding offer reaches impolite A: ignored
    await settle();
    expect(pair.a.session.snapshot().ignoreOffer).toBe(true);
    pair.a.session.handleSignal(inbound('webrtc.ice', ID_B, { gen: 1, candidate: 'candidate:of-ignored-offer' }));
    await settle();
    expect(pair.warnings).toEqual([]); // silently dropped
    pa.failCandidates = false;
    await pair.link.drain();
    pair.a.session.handleSignal(inbound('webrtc.ice', ID_B, { gen: 1, candidate: '' }));
    await settle();
    expect(pa.candidates[pa.candidates.length - 1]).toBeNull();
  });

  it('a candidate for a fresh responder without remote description and an ignored offer is not queued', async () => {
    const pair = makePair();
    pair.a.session.start();
    await settle();
    // A is impolite with a pending offer and no remote description yet: a colliding B offer is ignored, its candidates dropped
    pair.a.session.handleSignal(inbound('webrtc.offer', ID_B, { gen: 1, sdp: 'v=0\r\n', transceivers: pair.a.session.roleMap() }));
    await settle();
    pair.a.session.handleSignal(inbound('webrtc.ice', ID_B, { gen: 1, candidate: 'candidate:z' }));
    await settle();
    expect(pair.a.session.snapshot().ignoreOffer).toBe(true);
    expect(pair.a.session.snapshot().pendingCandidates).toBe(0);
  });

  it('local candidates leave as webrtc.ice with the generation, "" for end-of-candidates, and no bundle of fields that are null', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').emitCandidate('candidate:9');
    pcOf(pair, 'a').emitCandidate(null);
    const ice = pair.sent(ID_A, 'webrtc.ice');
    expect(ice[ice.length - 2]?.payload).toMatchObject({ gen: 1, candidate: 'candidate:9', sdpMid: '0', sdpMLineIndex: 0 });
    expect(ice[ice.length - 1]?.payload).toEqual({ gen: 1, candidate: '' });
  });
});

describe('generations', () => {
  it('a message of an older generation is dropped; a newer one rebuilds the pair and the old PC is closed once', async () => {
    const pair = makePair();
    await pair.connect();
    const oldPc = pcOf(pair, 'b');
    const oldOffer = pair.sent(ID_A, 'webrtc.offer')[0];
    // a rebuild from A: gen 2
    pair.a.session.resync();
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    expect(pair.b.session.gen).toBe(2);
    expect(oldPc.closeCalls).toBe(1);
    expect(pair.b.factory.created).toHaveLength(2);
    // the stale gen-1 offer arrives late
    pair.b.session.handleSignal(oldOffer as unknown as WebRtcInbound);
    pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen: 1, candidate: 'candidate:old' }));
    await settle();
    expect(pair.b.factory.created).toHaveLength(2);
    expect(pcOf(pair, 'b').candidates).toHaveLength(0);
    // a newer generation with no restart implicitly rebuilds
    pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen: 4, candidate: 'candidate:new' }));
    await settle();
    expect(pair.b.session.gen).toBe(4);
    expect(pair.b.factory.created).toHaveLength(3);
    expect(pair.b.session.snapshot().pendingCandidates).toBe(1);
    expect(pair.warnings).toEqual([]);
  });

  it('a rebuild releases the old generation: streams become null, channels are reported closed and closed', async () => {
    const pair = makePair();
    const closed: string[] = [];
    pair.b.session.on('channel.closed', (e) => closed.push(`${String(e.gen)}:${e.kind}`));
    await pair.connect();
    const oldChannels = [...channelsOf(pcOf(pair, 'b'))];
    pair.b.session.resync();
    await settle();
    expect(closed).toEqual(['1:collab', '1:file']);
    expect(oldChannels.map((c) => c.closeCalls)).toEqual([1, 1]);
    const nulls = pair.b.events.filter((e) => e.type === 'peer.stream' && (e.payload as { stream: unknown }).stream === null);
    expect(nulls).toHaveLength(3);
  });

  it('simultaneous rebuilds with the same gen: the impolite side wins, the polite side becomes the receiver', async () => {
    const pair = makePair();
    await pair.connect();
    pair.a.session.resync();
    pair.b.session.resync();
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    expect(pair.b.session.gen).toBe(2);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.a.session.roleMap()).toEqual(pair.b.session.roleMap());
    expect(Object.keys(pair.a.session.roleMap())).toHaveLength(4);
    expect(pair.warnings).toEqual([]);
    expect(pcOf(pair, 'a').errors).toEqual([]);
    expect(pcOf(pair, 'b').errors).toEqual([]);
  });

  it('resync is a no-op while the pair is connected', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('connected');
    expect(pair.a.session.resync()).toBe(false);
    expect(pair.a.session.gen).toBe(1);
    pcOf(pair, 'a').setIceState('disconnected');
    expect(pair.a.session.resync(4)).toBe(true);
    expect(pair.a.session.gen).toBe(5);
    expect(pair.sent(ID_A, 'webrtc.restart').pop()?.payload).toEqual({ gen: 5, reason: 'resync' });
  });
});

describe('no_offer fallback', () => {
  it('an existing member without an offer after 10 s asks no_offer and becomes the initiator of gen+1', async () => {
    const pair = makePair();
    pair.a.session.start();
    pair.b.session.start();
    await settle();
    pair.link.queued(ID_A).length = 0; // the joiner's first offer is lost
    pair.clock.advance(9_999);
    await settle();
    expect(pair.sent(ID_B, 'webrtc.restart')).toHaveLength(0);
    pair.clock.advance(1);
    await pair.link.drain();
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 2, reason: 'no_offer' });
    expect(pair.a.session.gen).toBe(2);
    expect(pair.b.session.gen).toBe(2);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.sent(ID_B, 'webrtc.offer')[0]?.payload['gen']).toBe(2);
    // the late gen-1 offer is stale
    const late = pair.sent(ID_A, 'webrtc.offer')[0];
    pair.b.session.handleSignal(late as unknown as WebRtcInbound);
    await settle();
    expect(pair.b.session.gen).toBe(2);
    expect(pair.warnings).toEqual([]);
  });

  it('the timer is cancelled by the first offer', async () => {
    const pair = makePair();
    await pair.connect();
    pair.clock.advance(60_000);
    await settle();
    expect(pair.sent(ID_B, 'webrtc.restart')).toHaveLength(0);
    expect(pair.b.session.gen).toBe(1);
  });
});

describe('ICE recovery', () => {
  it('impolite: failed -> restartIce() in the same generation, offer carries iceRestart', async () => {
    const pair = makePair();
    await pair.connect();
    await failIce(pair, 'a');
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
    const restart = pair.sent(ID_A, 'webrtc.offer').pop();
    expect(restart?.payload).toMatchObject({ gen: 1, iceRestart: true });
    expect(pair.a.session.gen).toBe(1);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pair.sent(ID_A, 'webrtc.restart')).toHaveLength(0);
  });

  it('polite: failed -> webrtc.restart{ice_failed, gen} and never restartIce(); the impolite peer restarts', async () => {
    const pair = makePair();
    await pair.connect();
    await failIce(pair, 'b');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'ice_failed' });
    expect(pcOf(pair, 'b').restartIceCalls).toBe(0);
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
    expect(pair.sent(ID_A, 'webrtc.offer').pop()?.payload).toMatchObject({ iceRestart: true });
    // an ice_failed for another generation, or arriving at the polite side, is ignored
    pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 7, reason: 'ice_failed' }));
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 1, reason: 'ice_failed' }));
    await pair.link.drain();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
    expect(pcOf(pair, 'b').restartIceCalls).toBe(0);
  });

  it('both ICE events of one failure (ice + connection state) cause one restart', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('failed');
    await pair.link.drain();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
    expect(pair.a.session.snapshot().restartCount).toBe(1);
  });

  it('disconnected only counts after 5 s and is cancelled by a recovery', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('disconnected');
    pair.clock.advance(4_999);
    await settle();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(0);
    pcOf(pair, 'a').setIceState('connected');
    pair.clock.advance(60_000);
    await settle();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(0);
    pcOf(pair, 'a').setIceState('disconnected');
    pair.clock.advance(5_000);
    await pair.link.drain();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(1);
  });

  it('3 failed restarts escalate to a rebuild: restart{rebuild, gen+1}, both rebuild, DataChannels reopen', async () => {
    const pair = makePair();
    await pair.connect();
    for (let i = 0; i < 3; i++) {
      await failIce(pair, 'a');
      recoverIce(pair, 'a');
    }
    expect(pcOf(pair, 'a').restartIceCalls).toBe(3);
    expect(pair.a.session.gen).toBe(1);
    const oldA = pcOf(pair, 'a');
    const oldB = pcOf(pair, 'b');
    await failIce(pair, 'a');
    expect(pair.sent(ID_A, 'webrtc.restart').pop()?.payload).toEqual({ gen: 2, reason: 'rebuild' });
    expect(pair.a.session.gen).toBe(2);
    expect(pair.b.session.gen).toBe(2);
    expect(oldA.closeCalls).toBe(1);
    expect(oldB.closeCalls).toBe(1);
    expect(channelsOf(pcOf(pair, 'a'))).toHaveLength(2);
    expect(channelsOf(pcOf(pair, 'b'))).toHaveLength(2);
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.sent(ID_A, 'webrtc.offer').pop()?.payload['gen']).toBe(2);
  });

  it('30 s without recovery after the first failure also rebuilds', async () => {
    const pair = makePair();
    await pair.connect();
    await failIce(pair, 'a');
    pair.clock.advance(29_999);
    await settle();
    expect(pair.a.session.gen).toBe(1);
    pair.clock.advance(1);
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    expect(pair.b.session.gen).toBe(2);
  });

  it('reaching connected resets the counters and cancels the escalation timer', async () => {
    const pair = makePair();
    await pair.connect();
    await failIce(pair, 'a');
    recoverIce(pair, 'a');
    pcOf(pair, 'a').setIceState('connected');
    expect(pair.a.session.snapshot().restartCount).toBe(0);
    pair.clock.advance(120_000);
    await settle();
    expect(pair.a.session.gen).toBe(1);
  });

  it('gives up after the second rebuild in 5 minutes; retry() reopens', async () => {
    const pair = makePair();
    await pair.connect();
    const states: string[] = [];
    pair.a.session.on('state', (e) => states.push(`${e.status}${e.reason === undefined ? '' : `:${e.reason}`}`));
    const rebuildNow = async (): Promise<void> => {
        pair.clock.advance(31_000);
      await failIce(pair, 'a');
      pair.clock.advance(31_000);
      await pair.link.drain();
    };
    await rebuildNow();
    expect(pair.a.session.gen).toBe(2);
    await rebuildNow();
    expect(pair.a.session.gen).toBe(3);
    await rebuildNow();
    expect(pair.a.session.status).toBe('failed');
    expect(states).toContain('failed:gave_up');
    expect(pair.a.events.filter((e) => e.type === 'peer.connection').pop()?.payload).toMatchObject({ ice: 'failed' });
    const last = pair.a.factory.created[pair.a.factory.created.length - 1];
    expect(last?.closeCalls).toBe(1);
    expect(pair.clock.pending).toBe(0);
    pair.a.session.retry();
    await pair.link.drain();
    expect(pair.a.session.status).toBe('active');
    expect(pair.a.session.gen).toBe(4);
    // B counted the same two rebuilds as remote-driven, so the third one made it fail too: only its own retry()
    // reopens it, and A (whose offer B dropped while failed) resyncs
    expect(pair.b.session.status).toBe('failed');
    pair.b.session.retry();
    pair.a.session.resync();
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(pair.b.session.gen);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
  });

  it('signaling offline: an unsent offer is resent until it goes through', async () => {
    const pair = makePair();
    pair.link.online.set(ID_A, false);
    pair.a.session.start();
    pair.b.session.start();
    await settle();
    expect(pair.link.sentLog).toHaveLength(0);
    pair.link.online.set(ID_A, true);
    pair.clock.advance(2_000);
    await pair.link.drain();
    expect(pair.sent(ID_A, 'webrtc.offer')).toHaveLength(1);
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
  });
});

describe('path detection', () => {
  it('peer.path comes from getStats while connected: direct, relayed, only on change', async () => {
    const pair = makePair({ statsIntervalMs: 5_000 });
    await pair.connect();
    const pa = pcOf(pair, 'a');
    pa.statsReport = makeStats('srflx', 'host', 0.0234);
    pa.setIceState('connected');
    await settle();
    const paths = () => pair.a.events.filter((e) => e.type === 'peer.path').map((e) => e.payload);
    expect(paths()).toEqual([{ peerId: ID_B, path: 'direct', rttMs: 23 }]);
    pair.clock.advance(5_000);
    await settle();
    expect(paths()).toHaveLength(1); // unchanged: not emitted again
    pa.statsReport = makeStats('relay', 'host', 0.05);
    pair.clock.advance(5_000);
    await settle();
    expect(paths().pop()).toEqual({ peerId: ID_B, path: 'relayed', rttMs: 50 });
  });

  it('polling stops at teardown', async () => {
    const pair = makePair({ statsIntervalMs: 5_000 });
    await pair.connect();
    pcOf(pair, 'a').statsReport = makeStats('host', 'host');
    pcOf(pair, 'a').setIceState('connected');
    await settle();
    expect(pair.clock.pending).toBeGreaterThan(0);
    pair.a.session.close();
    expect(pair.clock.pending).toBe(pair.b.session.snapshot().status === 'active' ? 0 : pair.clock.pending);
  });

  it('selectedPathFromStats: remote relay counts, nominated pair fallback, unknown without a pair', () => {
    expect(selectedPathFromStats(makeStats('host', 'relay')).path).toBe('relayed');
    const noTransport = new Map<string, unknown>([
      ['P', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'L', remoteCandidateId: 'R' }],
      ['L', { type: 'local-candidate', candidateType: 'host' }],
      ['R', { type: 'remote-candidate', candidateType: 'prflx' }],
    ]);
    expect(selectedPathFromStats(noTransport).path).toBe('direct');
    expect(selectedPathFromStats(new Map<string, unknown>()).path).toBe('unknown');
  });
});

describe('fingerprint authentication hook', () => {
  it('signs offers and answers and aborts the pair on a mismatch', async () => {
    const pair = makePair({
      extra: (self) => ({
        fpAuth: {
          sign: (_sdp, kind) => `sig-${self}-${kind}`,
          verify: (_sdp, kind, fp) => self !== 'b' || (kind === 'offer' && fp === 'wrong'),
        },
      }),
    });
    await pair.connect();
    expect(pair.sent(ID_A, 'webrtc.offer')[0]?.payload['fpAuth']).toBe('sig-a-offer');
    expect(pair.b.session.status).toBe('failed');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'fp_mismatch' });
    expect(pair.a.session.status).toBe('failed'); // received fp_mismatch: aborted too
    expect(pair.b.factory.created[0]?.closeCalls).toBe(1);
    expect(pair.a.factory.created[0]?.closeCalls).toBe(1);
  });
});

describe('cleanup', () => {
  it('close() releases the PC once, the channels, every listener and timer, the remote streams; local tracks untouched', async () => {
    const pair = makePair({ statsIntervalMs: 5_000, aTracks: { mic: 'audio', cam: 'video' } });
    await pair.connect();
    const pa = pcOf(pair, 'a');
    pa.setIceState('disconnected'); // arms the 5 s timer
    pa.statsReport = makeStats('host', 'host');
    const closedEvents: string[] = [];
    pair.a.session.on('channel.closed', (e) => closedEvents.push(e.kind));
    pair.a.session.close();
    pair.a.session.close();
    expect(pa.closeCalls).toBe(1);
    expect(pa.listenerCount()).toBe(0);
    expect(channelsOf(pa).map((c) => c.closeCalls)).toEqual([1, 1]);
    expect(closedEvents).toEqual(['collab', 'file']);
    expect(pair.a.session.status).toBe('closed');
    const nulls = pair.a.events.filter((e) => e.type === 'peer.stream' && (e.payload as { stream: unknown }).stream === null);
    expect(nulls).toHaveLength(3);
    expect(pair.a.events.filter((e) => e.type === 'peer.connection').pop()?.payload).toMatchObject({ ice: 'closed' });
    for (const track of pair.a.tracks.values()) expect(track.stopCalls).toBe(0);
    // nothing runs after close
    pair.a.session.handleSignal(inbound('webrtc.offer', ID_B, { gen: 9, sdp: 'v=0\r\n', transceivers: {} }));
    await settle();
    expect(pair.a.factory.created).toHaveLength(1);
  });

  it('a session with nothing else alive leaves zero timers and zero listeners', async () => {
    const pair = makePair({ statsIntervalMs: 5_000 });
    await pair.connect();
    pcOf(pair, 'a').setIceState('disconnected');
    pcOf(pair, 'b').setIceState('connected');
    await settle();
    pair.a.session.close();
    pair.b.session.close();
    expect(pair.clock.pending).toBe(0);
    expect(pcOf(pair, 'a').listenerCount() + pcOf(pair, 'b').listenerCount()).toBe(0);
    expect(pcOf(pair, 'b').closeCalls).toBe(1);
  });

  it('close() before start() and a session closed mid-negotiation do not throw or leak', async () => {
    const pair = makePair();
    pair.a.session.close();
    pair.a.session.start();
    expect(pair.a.factory.created).toHaveLength(0);
    pair.b.session.start();
    pair.a.session.handleSignal(inbound('webrtc.ice', ID_B, { gen: 1, candidate: 'candidate:1' }));
    pair.b.session.handleSignal(inbound('webrtc.offer', ID_A, { gen: 1, sdp: 'v=0\r\n', transceivers: {} }));
    pair.b.session.close();
    await settle();
    expect(pcOf(pair, 'b').closeCalls).toBe(1);
    expect(pair.clock.pending).toBe(0);
  });

  it('setIceConfiguration applies TURN credentials to the live connection', async () => {
    const pair = makePair();
    await pair.connect();
    pair.a.session.setIceConfiguration({ iceServers: [{ urls: 'turn:t' }] });
    expect(pcOf(pair, 'a').configuration).toEqual({ iceServers: [{ urls: 'turn:t' }] });
  });
});

describe('hardening against a misbehaving remote or a stuck browser', () => {
  it('a flood of increasing generations creates a bounded number of PCs and ends failed', async () => {
    const pair = makePair();
    pair.b.session.start();
    for (let gen = 2; gen <= 60; gen++) pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen, candidate: `candidate:${String(gen)}` }));
    await settle(200);
    expect(pair.b.factory.created.length).toBeLessThanOrEqual(3);
    expect(pair.b.session.status).toBe('failed');
    expect(pair.b.session.gen).toBeLessThanOrEqual(3);
    const created = pair.b.factory.created.length;
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: pair.b.session.gen + 1, reason: 'rebuild' }));
    await settle();
    expect(pair.b.factory.created).toHaveLength(created); // failed is terminal until retry()
    expect(pair.clock.pending).toBe(0);
  });

  it('refuses u32 overflow and generations too far ahead', async () => {
    const pair = makePair();
    await pair.connect();
    for (const gen of [4294967295, 4294967296, 1e12, 3.5, 0, -1, 18]) {
      pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen, candidate: 'candidate:x' }));
      pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen, reason: 'rebuild' }));
    }
    await settle();
    expect(pair.b.session.gen).toBe(1);
    expect(pair.b.session.status).toBe('active');
    expect(pair.b.factory.created).toHaveLength(1);
    expect(pair.b.session.snapshot().knownGen).toBe(0); // absurd generations never poison knownGen
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 3, reason: 'rebuild' })); // within MAX_GEN_JUMP
    expect(pair.b.session.gen).toBe(3);
  });

  it('a setRemoteDescription that never settles escalates to a rebuild after 10 s and the remote rebuild is not queued behind it', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'b').hangRemote = true;
    pair.a.session.changeCodecs([]); // B's setRemoteDescription(offer) will hang
    await pair.link.drain();
    expect(pair.b.session.gen).toBe(1);
    pair.clock.advance(9_999);
    await settle();
    expect(pair.b.session.gen).toBe(1);
    pair.clock.advance(1);
    await settle();
    expect(pair.b.session.gen).toBe(2);
    expect(pair.sent(ID_B, 'webrtc.restart').pop()?.payload).toEqual({ gen: 2, reason: 'rebuild' });
    expect(pair.warnings.some((w) => String(w[0]).includes('timed out'))).toBe(true);
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    pair.a.session.close();
    pair.b.session.close();
    expect(pair.clock.pending).toBe(0);
  });

  it('a remote rebuild is applied at once even while an operation hangs, and the chain resumes', async () => {
    const pair = makePair();
    pair.b.session.start();
    pcOf(pair, 'b').hangRemote = true;
    pair.a.session.start();
    await pair.link.drain();
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 2, reason: 'rebuild' }));
    expect(pair.b.session.gen).toBe(2); // synchronous
    pair.a.session.resync(); // A moves to gen 2 as the initiator
    await pair.link.drain();
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.b.session.gen).toBe(pair.a.session.gen);
  });

  it('an fpAuth hook that never resolves also times out into a rebuild', async () => {
    const pair = makePair({ extra: (self) => (self === 'b' ? { fpAuth: { sign: () => undefined, verify: () => new Promise<boolean>(() => undefined) } } : {}) });
    pair.a.session.start();
    pair.b.session.start();
    await pair.link.drain();
    pair.clock.advance(10_000);
    await settle();
    expect(pair.b.session.gen).toBe(2);
    pair.b.session.close();
    pair.a.session.close();
    expect(pair.clock.pending).toBe(0);
  });

  it('a flood of ice_failed requests does not loop restartIce: one restart, then escalation; ignored while connected', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('connected');
    for (let i = 0; i < 20; i++) pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 1, reason: 'ice_failed' }));
    await settle();
    expect(pcOf(pair, 'a').restartIceCalls).toBe(0); // connected: nothing to restart
    pcOf(pair, 'a').setIceState('checking');
    for (let i = 0; i < 20; i++) pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 1, reason: 'ice_failed' }));
    await settle();
    const firstPc = pair.a.factory.created[0];
    expect(firstPc?.restartIceCalls).toBeLessThanOrEqual(1);
    expect(pair.a.session.gen).toBe(2); // the surplus counted as failed restarts and escalated
  });

  it('fp_mismatch is terminal: resync and remote messages do not reopen the pair, retry() does', async () => {
    const pair = makePair({ extra: (self) => (self === 'b' ? { fpAuth: { sign: () => undefined, verify: () => false } } : {}) });
    await pair.connect();
    expect(pair.b.session.status).toBe('failed');
    const created = pair.b.factory.created.length;
    expect(pair.b.session.resync()).toBe(false);
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 2, reason: 'rebuild' }));
    pair.b.session.handleSignal(inbound('webrtc.offer', ID_A, { gen: 2, sdp: 'v=0\r\n', transceivers: {} }));
    await settle();
    expect(pair.b.factory.created).toHaveLength(created);
    expect(pair.b.session.status).toBe('failed');
    pair.b.session.retry();
    expect(pair.b.factory.created).toHaveLength(created + 1);
    expect(pair.b.session.status).toBe('active'); // the retrier initiates the new generation
  });

  it('the role map is fixed for a generation: a description that swaps cam and screen is rejected, repeated ones escalate', async () => {
    const pair = makePair();
    await pair.connect();
    const swapped = { '1': 'mic', '2': 'screen', '3': 'cam', '4': 'screen-audio' };
    const pa = pcOf(pair, 'a');
    const before = pa.remoteDescription?.sdp;
    for (let i = 0; i < 2; i++) {
      pair.a.session.handleSignal(inbound('webrtc.offer', ID_B, { gen: 1, sdp: `v=0\r\no=- 9 ${String(i)} IN IP4 0\r\n`, transceivers: swapped }));
      await settle();
    }
    expect(pa.remoteDescription?.sdp).toBe(before);
    expect(pair.warnings.filter((w) => String(w[0]).includes('remaps'))).toHaveLength(2);
    expect(pair.a.session.gen).toBe(1);
    pair.a.session.handleSignal(inbound('webrtc.offer', ID_B, { gen: 1, sdp: 'v=0\r\no=- 9 9 IN IP4 0\r\n', transceivers: swapped }));
    await settle();
    expect(pair.a.session.gen).toBe(2); // third negotiation error escalates
  });

  it('exposes sctp.maxMessageSize once negotiated', async () => {
    const pair = makePair();
    expect(pair.a.session.maxMessageSize).toBeNull();
    await pair.connect();
    expect(pair.a.session.maxMessageSize).toBe(262144);
    expect(pair.b.session.maxMessageSize).toBe(262144);
  });

  it('candidates of an old ICE generation (stale ufrag after a restart) are dropped without a warning', async () => {
    const pair = makePair();
    await pair.connect();
    const staleUfrag = pcOf(pair, 'a').offersCreated[0]?.match(/a=ice-ufrag:(\S+)/)?.[1] ?? '';
    await failIce(pair, 'a'); // restart: A and B get new credentials
    expect(staleUfrag).not.toBe('');
    pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen: 1, candidate: 'candidate:old', usernameFragment: staleUfrag }));
    await settle();
    expect(pair.warnings).toEqual([]);
    expect(pcOf(pair, 'b').errors).toContain('OperationError');
  });

  it('the fake sender rejects a track of the wrong kind like a browser', async () => {
    const pair = makePair();
    await pair.connect();
    const sender = pcOf(pair, 'a').transceivers[1]?.sender;
    await expect(sender?.replaceTrack(new FakeMediaTrack('audio').asTrack())).rejects.toBeInstanceOf(TypeError);
  });
});

describe('divergence, silence and re-entrancy', () => {
  const diverge = async (pair: Pair): Promise<void> => {
    // A retries 5 times while B is cut off: B misses everything A sent (g6 vs g1)
    pair.link.online.set(ID_B, false);
    for (let i = 0; i < 5; i++) {
      pair.a.session.retry();
      await settle();
    }
    pair.link.queued(ID_A).length = 0;
    pair.link.online.set(ID_B, true);
  };
  const settleBy = async (pair: Pair, totalMs: number): Promise<void> => {
    for (let t = 0; t < totalMs; t += 5_000) {
      pair.clock.advance(5_000);
      await pair.link.drain();
    }
  };
  const converged = (pair: Pair): boolean =>
    pair.a.session.status === 'active' && pair.b.session.status === 'active' && pair.a.session.gen === pair.b.session.gen && pcOf(pair, 'a').signalingState === 'stable' && pcOf(pair, 'b').signalingState === 'stable';

  it('N1: sides that drifted more than MAX_GEN_JUMP apart reconverge by themselves (B resyncs, A stuck at a higher gen)', async () => {
    const pair = makePair();
    await pair.connect();
    await diverge(pair);
    expect(pair.a.session.gen).toBe(6);
    pair.b.session.resync(); // B alone knows nothing of g6: g2, which A drops as stale
    await pair.link.drain();
    await settleBy(pair, 120_000);
    expect(converged(pair)).toBe(true);
    expect(pair.a.session.gen).toBeGreaterThan(6);
  });

  it('N1: a far-ahead implicit message is followed with a counted resync rebuild at max(gen, knownGen)+1', async () => {
    const pair = makePair();
    await pair.connect();
    pair.b.session.handleSignal(inbound('webrtc.ice', ID_A, { gen: 9, candidate: 'candidate:far' }));
    await settle();
    expect(pair.b.session.snapshot().knownGen).toBe(9);
    expect(pair.b.session.gen).toBe(10);
    expect(pair.sent(ID_B, 'webrtc.restart').pop()?.payload).toEqual({ gen: 10, reason: 'resync' });
    expect(pair.b.session.snapshot().rebuilds).toBe(1);
    // resync() without an argument builds on the remembered generation: max(gen 10, known 9) + 1
    expect(pair.b.session.resync()).toBe(true);
    expect(pair.b.session.gen).toBe(11);
    expect(pair.sent(ID_B, 'webrtc.restart').pop()?.payload).toEqual({ gen: 11, reason: 'resync' });
  });

  it('N1: a far hostile jump is bounded: dropped beyond MAX_GEN_RESYNC_JUMP, counted below it, quota ends in failed', () => {
    const pair = makePair();
    pair.b.session.start();
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 1 + 17, reason: 'rebuild' }));
    expect(pair.b.session.gen).toBe(1);
    for (let i = 0; i < 4; i++) pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: pair.b.session.gen + 16, reason: 'rebuild' }));
    expect(pair.b.session.status).toBe('failed');
    expect(pair.b.session.gen).toBeLessThanOrEqual(1 + 32);
  });

  it('N2: an offer with no answer escalates after ANSWER_TIMEOUT_MS, then gives up: the silent peer ends failed too', async () => {
    const pair = makePair();
    await pair.connect();
    // B fails (3 rebuild frames from A while B cannot answer) and A keeps retrying into the void
    for (let i = 0; i < 3; i++) {
      pair.b.session.retry();
      await pair.link.drain();
    }
    expect(pair.a.session.status).toBe('failed');
    await settleBy(pair, 70_000);
    expect(pair.b.session.status).toBe('failed');
    expect(pair.clock.pending).toBe(0);
    // s3: manual retry from both sides reconverges
    pair.a.session.retry();
    pair.b.session.retry();
    await pair.link.drain();
    await settleBy(pair, 60_000);
    expect(converged(pair)).toBe(true);
  });

  it('N2: the answer watchdog is disarmed by the answer and by close(): zero timers in every state', async () => {
    const pair = makePair();
    pair.a.session.start();
    pair.b.session.start();
    await pair.link.drain();
    pair.clock.advance(60_000);
    await settle();
    expect(pair.a.session.gen).toBe(1); // answered: no watchdog left
    const alone = makePair();
    alone.a.session.start();
    await settle();
    expect(alone.clock.pending).toBeGreaterThan(0);
    alone.a.session.close();
    expect(alone.clock.pending).toBe(0);
    const failed = makePair({ extra: (self) => (self === 'b' ? { fpAuth: { sign: () => undefined, verify: () => false } } : {}) });
    await failed.connect();
    failed.a.session.close();
    failed.b.session.close();
    expect(failed.clock.pending).toBe(0);
  });

  it('N3: remote rebuilds over the quota are ignored while the pair is connected', async () => {
    const pair = makePair();
    await pair.connect();
    const connect = (): void => {
      for (const side of ['a', 'b'] as const) pcOf(pair, side).setIceState('connected');
    };
    connect();
    // two honoured rebuilds (the quota), after each of which the pair reconnects
    for (const gen of [2, 3]) {
      pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen, reason: 'rebuild' }));
      await settle();
      connect();
    }
    expect(pair.a.session.gen).toBe(3);
    const created = pair.a.factory.created.length;
    for (let i = 0; i < 4; i++) pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: pair.a.session.gen + 1, reason: 'rebuild' }));
    await settle();
    expect(pair.a.session.status).not.toBe('failed');
    expect(pair.a.factory.created).toHaveLength(created);
    expect(pair.a.factory.current.closed).toBe(false);
    expect(pair.a.session.snapshot().suppressedRebuilds).toBe(4);
  });

  it('N3: a rejected role map or a failed SRD on a connected pair does not tear it down', async () => {
    const pair = makePair();
    await pair.connect();
    pcOf(pair, 'a').setIceState('connected');
    const swapped = { '1': 'mic', '2': 'screen', '3': 'cam', '4': 'screen-audio' };
    for (let i = 0; i < 4; i++) {
      pair.a.session.handleSignal(inbound('webrtc.offer', ID_B, { gen: 1, sdp: `v=0\r\no=- 7 ${String(i)} IN IP4 0\r\n`, transceivers: swapped }));
      await settle();
    }
    expect(pair.a.session.gen).toBe(1);
    expect(pair.a.session.status).toBe('active');
    expect(pair.a.session.snapshot().suppressedRebuilds).toBeGreaterThanOrEqual(1);
  });

  it('N4: a channel.closed listener that calls back into the session never sees two PCs', async () => {
    const pair = makePair();
    await pair.connect();
    let resyncInside: boolean | null = null;
    let createdInside = -1;
    pair.a.session.on('channel.closed', () => {
      pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 3, reason: 'rebuild' }));
      resyncInside = pair.a.session.resync();
      createdInside = pair.a.factory.created.length;
    });
    pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 2, reason: 'rebuild' }));
    expect(resyncInside).toBe(false);
    expect(createdInside).toBe(1); // nothing was created from inside the teardown
    await settle();
    expect(pair.a.factory.created.filter((pc) => !pc.closed)).toHaveLength(1);
    expect(pair.a.session.gen).toBe(3); // the deferred restart ran after the transition
  });
});

describe('close() is final at every point of a transition', () => {
  type Listener = 'channel.closed' | 'state' | 'peer.connection' | 'peer.stream';
  type Trigger = 'remote rebuild' | 'local rebuild (ICE escalation)' | 'retry' | 'resync' | 'answer watchdog';
  const listeners: Listener[] = ['channel.closed', 'state', 'peer.connection', 'peer.stream'];
  const triggers: Trigger[] = ['remote rebuild', 'local rebuild (ICE escalation)', 'retry', 'resync', 'answer watchdog'];
  const cases = triggers.flatMap((trigger) => listeners.map((listener) => [trigger, listener] as const));

  it.each(cases)('%s with close() called from the %s listener', async (trigger, listener) => {
    const pair = makePair();
    if (trigger === 'answer watchdog') {
      pair.a.session.start(); // its offer is never delivered
      await settle();
    } else {
      await pair.connect();
    }
    let fired = 0;
    const closeOnce = (): void => {
      fired++;
      pair.a.session.close();
    };
    const off = listener === 'peer.connection' || listener === 'peer.stream' ? pair.a.bus.on(listener, closeOnce) : pair.a.session.on(listener, closeOnce);
    switch (trigger) {
      case 'remote rebuild':
        pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 2, reason: 'rebuild' }));
        break;
      case 'local rebuild (ICE escalation)':
        pcOf(pair, 'a').setIceState('failed');
        pair.clock.advance(31_000);
        break;
      case 'retry':
        pair.a.session.retry();
        break;
      case 'resync':
        pair.a.session.resync();
        break;
      case 'answer watchdog':
        pair.clock.advance(15_000);
        break;
    }
    await settle();
    off();
    // `state` only fires when the status changes, and `peer.stream` only when streams exist
    if (listener === 'channel.closed' || listener === 'peer.connection') expect(fired).toBeGreaterThan(0);
    if (fired === 0) {
      pair.a.session.close();
      pair.b.session.close();
      return;
    }
    const sentByA = pair.link.sentLog.filter((m) => m.senderId === ID_A).length;
    pair.clock.advance(60_000);
    await pair.link.drain();
    expect(pair.a.session.status).toBe('closed');
    expect(pair.a.factory.created.filter((pc) => !pc.closed)).toHaveLength(0);
    expect(pair.a.factory.created.reduce((n, pc) => n + pc.listenerCount() + pc.channels.reduce((m, c) => m + c.listenerCount(), 0), 0)).toBe(0);
    expect(pair.a.factory.created.every((pc) => pc.closeCalls === 1)).toBe(true);
    expect(pair.link.sentLog.filter((m) => m.senderId === ID_A)).toHaveLength(sentByA); // a closed session sends nothing
    expect(pair.a.session.snapshot().signalingState).toBeNull();
    pair.b.session.close();
    expect(pair.clock.pending).toBe(0);
  });

  it('probe 5b: close() from channel.closed while a gen-2 restart arrives leaves nothing behind', async () => {
    const pair = makePair();
    await pair.connect();
    pair.a.session.on('channel.closed', () => {
      pair.a.session.close();
    });
    pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 2, reason: 'rebuild' }));
    await settle();
    expect(pair.a.session.status).toBe('closed');
    expect(pair.a.factory.created.filter((pc) => !pc.closed)).toHaveLength(0);
    expect(pair.a.factory.created).toHaveLength(1); // the new generation was never opened
    expect(pair.a.factory.created.reduce((n, pc) => n + pc.listenerCount(), 0)).toBe(0);
    const sent = pair.link.sentLog.length;
    pair.clock.advance(60_000);
    await settle();
    expect(pair.link.sentLog).toHaveLength(sent);
  });
});

describe('role map validation', () => {
  it('rejects unknown roles, duplicates, oversized maps and keeps __proto__ as data', () => {
    expect(parseRoleMap({ '1': 'mic', '2': 'cam' })?.get('2')).toBe('cam');
    expect(parseRoleMap({ '1': 'nope' })).toBeNull();
    expect(parseRoleMap({ '1': 'mic', '2': 'mic' })).toBeNull();
    expect(parseRoleMap(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [String(i), 'mic'])))).toBeNull();
    expect(parseRoleMap(JSON.parse('{"__proto__":"mic"}'))?.get('__proto__')).toBe('mic');
    expect(parseRoleMap([])).toBeNull();
    expect(parseRoleMap(null)).toBeNull();
  });
});

describe('rebuildAfterAbuse (P4-T10)', () => {
  it('is a counted rebuild: two are admitted, the third fails the pair visibly, retry quota untouched, failed stays failed', async () => {
    const pair = makePair();
    await pair.connect();
    const states: string[] = [];
    pair.a.session.on('state', (e) => states.push(`${e.status}${e.reason === undefined ? '' : `:${e.reason}`}`));
    expect(pair.a.session.rebuildAfterAbuse()).toBe('rebuilt');
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    expect(pair.a.session.rebuildAfterAbuse()).toBe('rebuilt');
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(3);
    expect(pair.a.session.snapshot().rebuilds).toBe(2);
    // the third one, even on a connected pair, ends in a visible terminal state
    expect(pair.a.session.rebuildAfterAbuse()).toBe('failed');
    expect(pair.a.session.status).toBe('failed');
    expect(states).toContain('failed:gave_up');
    const gen = pair.a.session.gen;
    expect(pair.a.session.rebuildAfterAbuse()).toBe('ignored'); // never reopens a failed pair
    expect(pair.a.session.status).toBe('failed');
    expect(pair.a.session.gen).toBe(gen);
  });
  it('is ignored before start and after close', () => {
    const pair = makePair();
    expect(pair.a.session.rebuildAfterAbuse()).toBe('ignored');
  });
});

describe('realignment of a pair after a restart that is not ahead (02 section 8.3 rule 4)', () => {
  const sessionsAt = (gen: number, extraA: Record<string, unknown> = {}): Pair => makePair({ extra: (self) => ({ initialGen: gen, ...(self === 'a' ? extraA : {}) }) });

  it('a peer that starts over with a low generation is answered with max(local, known) + 1 and follows, even when we look connected', async () => {
    const pair = sessionsAt(4);
    await pair.connect();
    pcOf(pair, 'b').setIceState('connected');
    expect(pair.b.session.gen).toBe(4);
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 2, reason: 'resync' }));
    await pair.link.drain();
    expect(pair.b.session.gen).toBe(5);
    expect(pair.a.session.gen).toBe(5);
    expect(pair.sent(ID_B, 'webrtc.restart').pop()?.payload).toMatchObject({ gen: 5, reason: 'resync' });
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    expect(pair.b.session.snapshot().rebuilds).toBe(1); // counted
  });

  it('a `rebuild` below our generation realigns too; `no_offer` below it does not', async () => {
    const pair = sessionsAt(4);
    await pair.connect();
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 3, reason: 'no_offer' }));
    await pair.link.drain();
    expect(pair.b.session.gen).toBe(4);
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 3, reason: 'rebuild' }));
    await pair.link.drain();
    expect(pair.b.session.gen).toBe(5);
    expect(pair.a.session.gen).toBe(5);
  });

  it('a side that resumed without state follows a remote far ahead once (gen 20), counted; a normal session would drop that jump', async () => {
    const pair = makePair({ extra: (self) => (self === 'a' ? { initialGen: 2, resumed: true } : { initialGen: 20 }) });
    pair.a.session.start();
    pair.b.session.start();
    pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 2, reason: 'resync' }));
    await pair.link.drain();
    expect(pair.b.session.gen).toBe(21);
    expect(pair.a.session.gen).toBe(21);
    expect(pcOf(pair, 'a').signalingState).toBe('stable');
    expect(pcOf(pair, 'b').signalingState).toBe('stable');
    // the allowance is spent: a second far jump is refused
    pair.a.session.handleSignal(inbound('webrtc.restart', ID_B, { gen: 21 + 40, reason: 'resync' }));
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(21);
    // an ordinary session never takes a jump beyond MAX_GEN_RESYNC_JUMP
    const plain = makePair();
    await plain.connect();
    plain.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 1 + 40, reason: 'resync' }));
    await plain.link.drain();
    expect(plain.b.session.gen).toBe(1);
  });

  it('a hostile peer repeating low-generation restarts is bounded by the 5 minute quota', async () => {
    const pair = sessionsAt(4);
    await pair.connect();
    for (let i = 0; i < 6; i++) {
      pcOf(pair, 'b').setIceState('connected');
      pair.b.session.handleSignal(inbound('webrtc.restart', ID_A, { gen: 1, reason: 'resync' }));
      await pair.link.drain();
    }
    const snap = pair.b.session.snapshot();
    expect(snap.rebuilds).toBeLessThanOrEqual(2);
    expect(pair.b.session.gen).toBeLessThanOrEqual(6);
    expect(snap.suppressedRebuilds).toBeGreaterThan(0);
    expect(pair.b.session.status).not.toBe('failed'); // the connected pair keeps its media
  });
});

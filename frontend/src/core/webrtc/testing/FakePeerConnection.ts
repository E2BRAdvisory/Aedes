/**
 * Deterministic in-memory `RTCPeerConnection` for the WebRTC engine tests (never bundled: nothing imports `testing/`).
 *
 * It models what Perfect Negotiation depends on: the signaling state machine with implicit rollback, `InvalidStateError`
 * for impossible transitions, a per-connection operations chain (like browsers), transceivers whose `mid` is assigned
 * by the first local offer, remote transceivers created from the offer text, `negotiationneeded` that fires only when
 * stable and refires after a rollback, `restartIce()`, negotiated DataChannels, and SDP text that the peer really parses.
 * `replaceTrack` never marks negotiation as needed.
 *
 * Also here: `FakeClock` (manual timers), `FakeMediaTrack`/`FakeMediaStream`, and `PeerLink` (two sessions wired through
 * an in-memory signaling bus with ordering, holding, duplicating and per-side "offline").
 */
import type {
  DataChannelLike,
  PcEventMap,
  PeerConnectionLike,
  PeerSession,
  RtpTransceiverLike,
  SessionClock,
  SignalPort,
  StatsReportLike,
  WebRtcInbound,
} from '../PeerSession';

// ---------------------------------------------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------------------------------------------

export class FakeClock implements SessionClock {
  private time = 1_000_000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  get pending(): number {
    return this.timers.size;
  }
  /** Moves time forward, running due timers in order (microtasks are the caller's business: `await settle()`). */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= target && (next === undefined || entry[1].at < next[1].at)) next = entry;
      if (next === undefined) break;
      this.timers.delete(next[0]);
      this.time = Math.max(this.time, next[1].at);
      next[1].fn();
    }
    this.time = target;
  }
}

/** Lets promise chains (the fake PC, the session's operations chain) run to quiescence. */
export async function settle(rounds = 60): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------------------------

let trackSeq = 0;
export class FakeMediaTrack {
  readonly id = `t${String(++trackSeq)}`;
  readyState: 'live' | 'ended' = 'live';
  stopCalls = 0;
  constructor(readonly kind: 'audio' | 'video') {}
  stop(): void {
    this.stopCalls++;
    this.readyState = 'ended';
  }
  asTrack(): MediaStreamTrack {
    return this as unknown as MediaStreamTrack;
  }
}

export class FakeMediaStream {
  readonly tracks: FakeMediaTrack[];
  constructor(tracks: readonly MediaStreamTrack[] = []) {
    this.tracks = tracks as unknown as FakeMediaTrack[];
  }
  getTracks(): MediaStreamTrack[] {
    return this.tracks as unknown as MediaStreamTrack[];
  }
  addTrack(track: MediaStreamTrack): void {
    this.tracks.push(track as unknown as FakeMediaTrack);
  }
}
export const fakeCreateStream = (tracks: MediaStreamTrack[]): MediaStream => new FakeMediaStream([...tracks]) as unknown as MediaStream;

// ---------------------------------------------------------------------------------------------------------------
// SDP (tiny, but really parsed by the peer)
// ---------------------------------------------------------------------------------------------------------------

type Dir = RTCRtpTransceiverDirection;
interface Section {
  kind: 'audio' | 'video' | 'application';
  mid: string;
  dir: Dir;
}
interface ParsedSdp {
  ufrag: string;
  fingerprint: string;
  sections: Section[];
}

function encodeSdp(version: number, ufrag: string, fingerprint: string, sections: readonly Section[]): string {
  const lines = ['v=0', `o=- 1 ${String(version)} IN IP4 127.0.0.1`, 's=-', `a=ice-ufrag:${ufrag}`, `a=fingerprint:sha-256 ${fingerprint}`];
  for (const s of sections) {
    lines.push(s.kind === 'application' ? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel' : `m=${s.kind} 9 RTP/AVP 0`, `a=mid:${s.mid}`);
    if (s.kind !== 'application') lines.push(`a=${s.dir}`);
  }
  return lines.join('\r\n') + '\r\n';
}

function parseSdp(sdp: string): ParsedSdp {
  const out: ParsedSdp = { ufrag: '', fingerprint: '', sections: [] };
  let cur: { kind: Section['kind']; mid: string; dir: Dir } | null = null;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=fingerprint:sha-256 ')) out.fingerprint = line.slice('a=fingerprint:sha-256 '.length);
    else if (line.startsWith('a=ice-ufrag:')) out.ufrag = line.slice('a=ice-ufrag:'.length);
    else if (line.startsWith('m=')) {
      const kind = line.slice(2).split(' ')[0] as Section['kind'];
      cur = { kind, mid: '', dir: 'sendrecv' };
      out.sections.push(cur);
    } else if (cur !== null && line.startsWith('a=mid:')) cur.mid = line.slice('a=mid:'.length);
    else if (cur !== null && /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line)) cur.dir = line.slice(2) as Dir;
  }
  return out;
}

function answerDir(offered: Dir, ours: Dir): Dir {
  const remoteSends = offered === 'sendrecv' || offered === 'sendonly';
  const remoteRecvs = offered === 'sendrecv' || offered === 'recvonly';
  const weSend = (ours === 'sendrecv' || ours === 'sendonly') && remoteRecvs;
  const weRecv = (ours === 'sendrecv' || ours === 'recvonly') && remoteSends;
  if (weSend && weRecv) return 'sendrecv';
  if (weSend) return 'sendonly';
  if (weRecv) return 'recvonly';
  return 'inactive';
}

// ---------------------------------------------------------------------------------------------------------------
// Transceiver, DataChannel
// ---------------------------------------------------------------------------------------------------------------

function invalidState(message: string): Error {
  const error = new Error(message);
  error.name = 'InvalidStateError';
  return error;
}

export class FakeSender {
  track: MediaStreamTrack | null;
  readonly replaced: (MediaStreamTrack | null)[] = [];
  constructor(
    private readonly pc: FakePeerConnection,
    private readonly kind: 'audio' | 'video',
    track: MediaStreamTrack | null,
  ) {
    this.track = track;
  }
  replaceTrack(track: MediaStreamTrack | null): Promise<void> {
    return this.pc.enqueueOp(() => {
      if (track !== null && track.kind !== this.kind) throw new TypeError('track kind does not match the sender');
      if (this.pc.closed) throw invalidState('closed');
      this.track = track;
      this.replaced.push(track);
    });
  }
}

export class FakeTransceiver {
  mid: string | null = null;
  currentDirection: Dir | null = null;
  trackFired = false;
  codecPreferences: unknown[] | null = null;
  readonly sender: FakeSender;
  readonly receiver: { readonly track: MediaStreamTrack };
  private dir: Dir;
  constructor(
    private readonly pc: FakePeerConnection,
    readonly kind: 'audio' | 'video',
    direction: Dir,
    track: MediaStreamTrack | null,
  ) {
    this.dir = direction;
    this.sender = new FakeSender(pc, kind, track);
    this.receiver = { track: new FakeMediaTrack(kind).asTrack() };
  }
  get direction(): Dir {
    return this.dir;
  }
  set direction(value: Dir) {
    if (value === this.dir) return;
    this.dir = value;
    this.pc.directionChanged();
  }
  setCodecPreferences(codecs: Iterable<unknown>): void {
    this.codecPreferences = [...codecs];
  }
}

export class FakeDataChannel {
  readyState: RTCDataChannelState = 'connecting';
  binaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  closeCalls = 0;
  readonly sent: unknown[] = [];
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  constructor(
    readonly label: string,
    readonly id: number | null,
    readonly init: RTCDataChannelInit,
  ) {}
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {
    this.closeCalls++;
    this.readyState = 'closed';
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------------------------------------------

type Slot = { kind: 'transceiver'; t: FakeTransceiver } | { kind: 'application'; mid: string | null };
type Listener = (event: never) => void;

export class FakePeerConnection {
  signalingState: RTCSignalingState = 'stable';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: { type: RTCSdpType; sdp: string } | null = null;
  remoteDescription: { type: RTCSdpType; sdp: string } | null = null;
  closed = false;
  /** When true, `addIceCandidate` rejects (stale ufrag, candidate of a discarded offer...). */
  failCandidates = false;
  /** `setRemoteDescription` never settles (a hung browser operation). */
  hangRemote = false;
  /** Times a remote offer was applied on top of our own pending offer (browsers always roll back implicitly). */
  implicitRollbacks = 0;
  /** `RTCPeerConnection.sctp` once an application section is negotiated. */
  sctp: { readonly maxMessageSize: number } | null = null;
  closeCalls = 0;
  restartIceCalls = 0;
  negotiationNeededEvents = 0;
  readonly offersCreated: string[] = [];
  /** Names of the DOMExceptions this fake threw (the session must never provoke one). */
  readonly errors: string[] = [];
  readonly candidates: (RTCIceCandidateInit | null)[] = [];
  readonly channels: FakeDataChannel[] = [];
  readonly transceivers: FakeTransceiver[] = [];
  configuration: RTCConfiguration;
  statsReport: StatsReportLike = new Map<string, unknown>();

  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly slots: Slot[] = [];
  private chain: Promise<void> = Promise.resolve();
  private needsNegotiation = false;
  private fireQueued = false;
  private restartFlag = false;
  private beforeOffer = { needs: false, restart: false };
  private version = 0;
  private ufragSeq = 0;
  private lastRemoteUfrag: string | null = null;
  private remoteUfragChanged = false;
  private ufrag: string;
  private midSeq = 0;
  /** DTLS identity of this connection (a new PC generation has a new one). */
  private readonly fingerprint: string;
  private remoteFingerprint: string | null = null;

  constructor(configuration: RTCConfiguration, readonly name = 'pc') {
    this.configuration = configuration;
    this.ufrag = `${name}-u0`;
    // 32 colon-separated hex pairs like a real SHA-256 DTLS fingerprint (the `#clavis` attestation parses it)
    this.fingerprint = Array.from({ length: 32 }, (_, i) => ((name.charCodeAt(i % Math.max(name.length, 1)) + i * 7) & 255).toString(16).toUpperCase().padStart(2, '0')).join(':');
  }

  // ---- events ---------------------------------------------------------------------------------------------------

  addEventListener<K extends keyof PcEventMap>(type: K, listener: (event: PcEventMap[K]) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener<K extends keyof PcEventMap>(type: K, listener: (event: PcEventMap[K]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
  private dispatch<K extends keyof PcEventMap>(type: K, event: PcEventMap[K]): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) (fn as (e: PcEventMap[K]) => void)(event);
  }

  // ---- test controls -----------------------------------------------------------------------------------------------

  /** Moves ICE like a browser does: `iceconnectionstatechange` then `connectionstatechange`. */
  setIceState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.connectionState = state === 'failed' ? 'failed' : state === 'connected' || state === 'completed' ? 'connected' : state === 'disconnected' ? 'disconnected' : state === 'closed' ? 'closed' : 'connecting';
    this.dispatch('iceconnectionstatechange', undefined);
    this.dispatch('connectionstatechange', undefined);
  }
  emitCandidate(candidate: string | null, sdpMid = '0'): void {
    this.dispatch('icecandidate', { candidate: candidate === null ? null : { candidate, sdpMid, sdpMLineIndex: 0, usernameFragment: this.ufrag } });
  }

  // ---- RTCPeerConnection surface -----------------------------------------------------------------------------------

  addTransceiver(trackOrKind: MediaStreamTrack | 'audio' | 'video', init: { direction: 'sendrecv' }): RtpTransceiverLike {
    this.assertOpen();
    const track = typeof trackOrKind === 'string' ? null : trackOrKind;
    const kind = typeof trackOrKind === 'string' ? trackOrKind : (trackOrKind.kind as 'audio' | 'video');
    const t = new FakeTransceiver(this, kind, init.direction, track);
    this.transceivers.push(t);
    this.slots.push({ kind: 'transceiver', t });
    this.markNegotiationNeeded();
    return t;
  }
  getTransceivers(): RtpTransceiverLike[] {
    return this.transceivers;
  }
  createDataChannel(label: string, init: RTCDataChannelInit): DataChannelLike {
    this.assertOpen();
    const channel = new FakeDataChannel(label, init.id ?? null, init);
    this.channels.push(channel);
    if (!this.slots.some((s) => s.kind === 'application')) {
      this.slots.push({ kind: 'application', mid: null });
      this.markNegotiationNeeded();
    }
    return channel as unknown as DataChannelLike;
  }
  restartIce(): void {
    this.assertOpen();
    this.restartIceCalls++;
    this.restartFlag = true;
    this.markNegotiationNeeded();
  }
  setConfiguration(configuration: RTCConfiguration): void {
    this.assertOpen();
    this.configuration = configuration;
  }
  getStats(): Promise<StatsReportLike> {
    return Promise.resolve(this.statsReport);
  }
  close(): void {
    this.closeCalls++;
    if (this.closed) return;
    this.closed = true;
    this.signalingState = 'closed';
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
  }

  setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void> {
    return this.enqueueOp(() => {
      this.assertOpen();
      const type = description?.type ?? (this.signalingState === 'have-remote-offer' ? 'answer' : 'offer');
      if (type === 'offer') {
        if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') throw invalidState(`offer in ${this.signalingState}`);
        if (this.signalingState === 'stable') this.beforeOffer = { needs: this.needsNegotiation, restart: this.restartFlag };
        for (const s of this.slots) {
          if (s.kind === 'transceiver') s.t.mid ??= String(this.midSeq++);
          else s.mid ??= String(this.midSeq++);
        }
        if (this.restartFlag) this.ufrag = `${this.name}-u${String(++this.ufragSeq)}`;
        this.restartFlag = false;
        this.needsNegotiation = false;
        const sdp = encodeSdp(++this.version, this.ufrag, this.fingerprint, this.slots.map((s) => (s.kind === 'transceiver' ? { kind: s.t.kind, mid: s.t.mid ?? '', dir: s.t.direction } : { kind: 'application' as const, mid: s.mid ?? '', dir: 'sendrecv' as const })));
        this.offersCreated.push(sdp);
        this.localDescription = { type: 'offer', sdp };
        this.signalingState = 'have-local-offer';
      } else if (type === 'answer') {
        if (this.signalingState !== 'have-remote-offer' || this.remoteDescription === null) throw invalidState(`answer in ${this.signalingState}`);
        const remote = parseSdp(this.remoteDescription.sdp);
        const sections: Section[] = remote.sections.map((r) => {
          if (r.kind === 'application') return { kind: 'application', mid: r.mid, dir: 'sendrecv' };
          const t = this.transceivers.find((x) => x.mid === r.mid);
          const ours = t?.direction ?? 'recvonly';
          const dir = answerDir(r.dir, ours);
          if (t !== undefined) t.currentDirection = dir;
          return { kind: r.kind, mid: r.mid, dir };
        });
        if (this.remoteUfragChanged) {
          // the remote restarted ICE: the answerer gets fresh credentials too
          this.ufrag = `${this.name}-u${String(++this.ufragSeq)}`;
          this.remoteUfragChanged = false;
        }
        this.localDescription = { type: 'answer', sdp: encodeSdp(++this.version, this.ufrag, this.fingerprint, sections) };
        this.setSignalingState('stable'); // a change made while the exchange was in flight is not in the answer: the flag stays
      } else {
        throw invalidState('rollback is not modelled');
      }
    });
  }

  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (this.hangRemote) return new Promise<void>(() => undefined);
    return this.enqueueOp(() => {
      this.assertOpen();
      const sdp = description.sdp ?? '';
      if (!sdp.startsWith('v=0')) throw invalidState('bad sdp');
      const parsed = parseSdp(sdp);
      // the DTLS fingerprint of an established transport cannot change: a description from another PC generation fails
      if (this.remoteFingerprint !== null && parsed.fingerprint !== this.remoteFingerprint) throw invalidState('remote fingerprint changed');
      if (description.type === 'offer') {
        if (this.signalingState === 'have-local-offer') {
          // implicit rollback of our own offer (perfect negotiation: only the polite side may ever get here)
          this.implicitRollbacks++;
          this.localDescription = null;
          this.needsNegotiation = this.beforeOffer.needs;
          this.restartFlag = this.beforeOffer.restart;
          this.signalingState = 'stable';
        }
        if (this.signalingState !== 'stable' && this.signalingState !== 'have-remote-offer') throw invalidState(`offer in ${this.signalingState}`);
        const fresh: FakeTransceiver[] = [];
        for (const section of parsed.sections) {
          if (section.kind === 'application') {
            if (!this.slots.some((s) => s.kind === 'application')) this.slots.push({ kind: 'application', mid: section.mid });
            continue;
          }
          if (this.transceivers.some((t) => t.mid === section.mid)) continue;
          const t = new FakeTransceiver(this, section.kind, 'recvonly', null);
          t.mid = section.mid;
          this.transceivers.push(t);
          this.slots.push({ kind: 'transceiver', t });
          fresh.push(t);
        }
        if (this.lastRemoteUfrag !== null && parsed.ufrag !== this.lastRemoteUfrag) this.remoteUfragChanged = true;
        this.lastRemoteUfrag = parsed.ufrag;
        this.remoteFingerprint = parsed.fingerprint;
        if (parsed.sections.some((x) => x.kind === 'application')) this.sctp = { maxMessageSize: 262144 };
        this.remoteDescription = { type: 'offer', sdp };
        this.signalingState = 'have-remote-offer';
        for (const t of fresh) this.fireTrack(t);
      } else if (description.type === 'answer') {
        if (this.signalingState !== 'have-local-offer') throw invalidState(`answer in ${this.signalingState}`);
        this.lastRemoteUfrag = parsed.ufrag;
        this.remoteFingerprint = parsed.fingerprint;
        if (parsed.sections.some((x) => x.kind === 'application')) this.sctp = { maxMessageSize: 262144 };
        this.remoteDescription = { type: 'answer', sdp };
        for (const section of parsed.sections) {
          const t = this.transceivers.find((x) => x.mid === section.mid);
          if (t === undefined) continue;
          // `section.dir` is the answerer's direction: it sends to us when it is sendrecv/sendonly
          t.currentDirection = section.dir === 'sendrecv' ? t.direction : section.dir === 'sendonly' ? 'recvonly' : section.dir === 'recvonly' ? 'sendonly' : 'inactive';
          if (section.dir === 'sendrecv' || section.dir === 'sendonly') this.fireTrack(t);
        }
        this.setSignalingState('stable');
      } else {
        throw invalidState('unsupported type');
      }
    });
  }

  addIceCandidate(candidate: RTCIceCandidateInit | null): Promise<void> {
    return this.enqueueOp(() => {
      this.assertOpen();
      if ((this.remoteDescription === null && candidate !== null) || this.failCandidates) throw invalidState('no remote description');
      const ufrag = candidate?.usernameFragment;
      if (typeof ufrag === 'string' && ufrag !== '' && this.remoteDescription !== null && !this.remoteDescription.sdp.includes(`a=ice-ufrag:${ufrag}`)) {
        const error = new Error('candidate of an old ICE generation (ufrag mismatch)');
        error.name = 'OperationError'; // what browsers throw for a candidate they cannot apply
        throw error;
      }
      this.candidates.push(candidate);
    });
  }

  // ---- internals -------------------------------------------------------------------------------------------------

  /** Browsers serialize setLocalDescription / setRemoteDescription / addIceCandidate on one chain. */
  enqueueOp(fn: () => void): Promise<void> {
    const run = this.chain.then(() => {
      try {
        fn();
      } catch (error) {
        if (error instanceof Error) this.errors.push(error.name);
        throw error;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  directionChanged(): void {
    // a direction change while stable needs negotiation; inside an exchange it is part of the answer being built
    if (this.signalingState === 'stable') this.markNegotiationNeeded();
  }

  private assertOpen(): void {
    if (this.closed) throw invalidState('closed');
  }

  private setSignalingState(state: RTCSignalingState): void {
    this.signalingState = state;
    if (state === 'stable') this.maybeFire();
  }

  private markNegotiationNeeded(): void {
    this.needsNegotiation = true;
    this.maybeFire();
  }

  private maybeFire(): void {
    if (!this.needsNegotiation || this.signalingState !== 'stable' || this.fireQueued || this.closed) return;
    this.fireQueued = true;
    queueMicrotask(() => {
      this.fireQueued = false;
      if (this.closed || !this.needsNegotiation || this.signalingState !== 'stable') return;
      this.negotiationNeededEvents++;
      this.dispatch('negotiationneeded', undefined);
    });
  }

  private fireTrack(t: FakeTransceiver): void {
    if (t.trackFired) return;
    t.trackFired = true;
    this.dispatch('track', { transceiver: t, track: t.receiver.track });
  }
}

/** Records every PC a session creates (one per generation) and hands them to tests. */
export class FakePcFactory {
  readonly created: FakePeerConnection[] = [];
  constructor(private readonly name = 'pc') {}
  readonly create = (configuration: RTCConfiguration): PeerConnectionLike => {
    const pc = new FakePeerConnection(configuration, `${this.name}${String(this.created.length)}`);
    this.created.push(pc);
    return pc;
  };
  get current(): FakePeerConnection {
    const pc = this.created[this.created.length - 1];
    if (pc === undefined) throw new Error('no PeerConnection created yet');
    return pc;
  }
}

/** Builds a stats report with one selected pair (`localType`/`remoteType` are the candidate types). */
export function makeStats(localType: string, remoteType: string, rttSeconds?: number): StatsReportLike {
  const map = new Map<string, unknown>();
  map.set('T', { type: 'transport', selectedCandidatePairId: 'P' });
  map.set('P', { type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', ...(rttSeconds === undefined ? {} : { currentRoundTripTime: rttSeconds }) });
  map.set('L', { type: 'local-candidate', candidateType: localType });
  map.set('R', { type: 'remote-candidate', candidateType: remoteType });
  return map;
}

// ---------------------------------------------------------------------------------------------------------------
// Two sessions on an in-memory signaling bus
// ---------------------------------------------------------------------------------------------------------------

export interface LinkedMessage {
  type: string;
  senderId: string;
  payload: Record<string, unknown>;
}

/** FIFO per direction (like one WebSocket), with holding, duplicating and an `online` switch per side. */
export class PeerLink {
  readonly queues = new Map<string, LinkedMessage[]>();
  readonly sentLog: LinkedMessage[] = [];
  readonly online = new Map<string, boolean>();
  private readonly sessions = new Map<string, PeerSession>();

  /** The `SignalPort` of the session whose peer id is `selfId`. */
  portOf(selfId: string): SignalPort {
    this.online.set(selfId, true);
    this.queues.set(selfId, []);
    return {
      send: (type, payload) => {
        if (this.online.get(selfId) !== true) return false;
        const message: LinkedMessage = { type, senderId: selfId, payload: payload as unknown as Record<string, unknown> };
        this.sentLog.push(message);
        this.queues.get(selfId)?.push(message);
        return true;
      },
    };
  }
  attach(selfId: string, session: PeerSession): void {
    this.sessions.set(selfId, session);
  }
  queued(from: string): LinkedMessage[] {
    return this.queues.get(from) ?? [];
  }
  /** Delivers the oldest queued message sent by `from` to the other session. Returns false when none. */
  deliverOne(from: string): boolean {
    const queue = this.queues.get(from);
    const message = queue?.shift();
    if (message === undefined) return false;
    for (const [id, session] of this.sessions) if (id !== from) session.handleSignal(message as unknown as WebRtcInbound);
    return true;
  }
  /** Re-delivers an old message (late duplicate, e.g. a relay replayed after a resume) to the other session. */
  redeliver(message: LinkedMessage): void {
    for (const [id, session] of this.sessions) if (id !== message.senderId) session.handleSignal(message as unknown as WebRtcInbound);
  }
  duplicateHead(from: string): void {
    const head = this.queues.get(from)?.[0];
    if (head !== undefined) this.queues.get(from)?.unshift(head);
  }
  /** Delivers everything, in both directions, until nothing is queued and all chains are idle. */
  async drain(maxRounds = 400): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      await settle();
      let any = false;
      for (const id of [...this.queues.keys()]) any = this.deliverOne(id) || any;
      if (!any) {
        await settle();
        if ([...this.queues.values()].every((q) => q.length === 0)) return;
      }
    }
    throw new Error('signaling did not quiesce');
  }
}

/** Test-only: N nodes (bus + PeerManager/MeshEngine + fake PCs) on one in-memory signaling hub. */
import { createEventBus, type CoreEventName, type CoreEvents, type EventBus } from '../../events/EventBus';
import { createMeshEngine, type MeshEngine } from '../MeshController';
import { PeerManager, type PeerManagerOptions } from '../PeerManager';
import type { SignalPort } from '../PeerSession';
import { FakeClock, FakePcFactory, fakeCreateStream, settle, type FakeMediaTrack, type FakePeerConnection } from './FakePeerConnection';
import { instrumentAll, withSenderParams } from './senderParams';
import type { TransceiverRole } from '../transceivers';

export const idOf = (n: number): string => `0190aaaa-0000-7000-8000-${String(n).padStart(12, '0')}`;

interface Queued {
  from: string;
  to: string;
  type: string;
  payload: unknown;
}

export interface Node {
  id: string;
  bus: EventBus;
  factory: FakePcFactory;
  manager: PeerManager;
  engine: MeshEngine | undefined;
  warnings: unknown[][];
  events: { type: CoreEventName; payload: unknown }[];
  tracks: Map<TransceiverRole, FakeMediaTrack>;
  online: boolean;
  joined: boolean;
  requests: number;
  refreshResult: unknown;
}

export interface NodeOptions {
  engine?: boolean;
  getVideoCapabilities?: () => readonly RTCRtpCodec[] | null;
  pollIntervalMs?: number;
  codec?: { preferH264?: boolean; av1?: boolean };
  manager?: Partial<PeerManagerOptions>;
  mux?: { attach(peerId: string, session: never): unknown; detach(peerId: string): void };
}

const peerInfo = (id: string): Record<string, unknown> => ({ peerId: id, displayName: id });

export class MeshNet {
  readonly clock = new FakeClock();
  readonly nodes = new Map<string, Node>();
  readonly sent: Queued[] = [];
  private readonly queue: Queued[] = [];
  readonly roomId = 'room-a';

  add(n: number, options: NodeOptions = {}): Node {
    const id = idOf(n);
    const bus = createEventBus();
    const factory = new FakePcFactory(`n${String(n)}-`);
    const warnings: unknown[][] = [];
    const events: Node['events'] = [];
    for (const type of ['peer.connection', 'peer.stream', 'peer.path'] as CoreEventName[]) bus.on(type, (payload: CoreEvents[typeof type]) => events.push({ type, payload }));
    const tracks = new Map<TransceiverRole, FakeMediaTrack>();
    const signaling: SignalPort = {
      send: (type, payload, opts) => {
        const node = this.nodes.get(id);
        if (node?.online !== true) return false;
        const q: Queued = { from: id, to: opts.targetPeerId, type, payload };
        this.queue.push(q);
        this.sent.push(q);
        return true;
      },
    };
    const logger = { warn: (...args: unknown[]) => warnings.push(args) };
    const base = {
      bus,
      signaling,
      createPeerConnection: withSenderParams(factory),
      createStream: fakeCreateStream,
      clock: this.clock,
      logger,
      statsIntervalMs: 0,
      assertClosed: true,
    };
    const node = { id, bus, factory, warnings, events, tracks, online: true, joined: false, requests: 0, refreshResult: undefined } as unknown as Node;
    if (options.engine === true) {
      node.engine = createMeshEngine({
        ...base,
        signalingClient: {
          request: () => {
            node.requests++;
            return node.refreshResult instanceof Error ? Promise.reject(node.refreshResult) : Promise.resolve({ kind: 'ack', result: node.refreshResult });
          },
        },
        random: () => 0.5,
        ...(options.mux ? { mux: options.mux } : {}),
        mesh: {
          pollIntervalMs: options.pollIntervalMs ?? 0,
          getVideoCapabilities: options.getVideoCapabilities ?? (() => null),
          codec: { preferH264: false, ...(options.codec ?? {}) },
        },
      });
      node.manager = node.engine.manager;
    } else {
      node.manager = new PeerManager({ ...base, localTrack: (role) => tracks.get(role)?.asTrack() ?? null, ...(options.manager ?? {}) });
      node.manager.start();
    }
    this.nodes.set(id, node);
    return node;
  }

  node(n: number): Node {
    const node = this.nodes.get(idOf(n));
    if (node === undefined) throw new Error(`no node ${String(n)}`);
    return node;
  }

  /** `room.joined` for `node` listing the other present nodes; the present ones get `room.peer.joined`. */
  join(node: Node, roomId = this.roomId, resumed = false): void {
    const others = [...this.nodes.values()].filter((o) => o !== node && o.joined);
    node.joined = true;
    node.bus.emit('room.joined', { type: 'room.joined', payload: { roomId, mainRoomId: roomId, resumed, self: peerInfo(node.id), peers: others.map((o) => peerInfo(o.id)), ice: { servers: [], transportPolicy: 'all', expiresAt: 0 } } } as unknown as CoreEvents['room.joined']);
    if (!resumed) for (const o of others) o.bus.emit('room.peer.joined', { type: 'room.peer.joined', payload: { peer: peerInfo(node.id) } } as unknown as CoreEvents['room.peer.joined']);
  }

  /** Server view of a leave: the others get `room.peer.left`, the leaver `room.exit`. */
  leave(node: Node, reason = 'left'): void {
    node.joined = false;
    node.bus.emit('room.exit', { reason: 'user' });
    for (const o of this.nodes.values()) if (o !== node && o.joined) o.bus.emit('room.peer.left', { type: 'room.peer.left', payload: { peerId: node.id, reason } } as unknown as CoreEvents['room.peer.left']);
  }

  deliverOne(): boolean {
    const q = this.queue.shift();
    if (q === undefined) return false;
    const target = this.nodes.get(q.to);
    if (target?.joined !== true) return true;
    target.bus.emit(q.type as 'webrtc.offer', { type: q.type, senderId: q.from, payload: q.payload } as unknown as CoreEvents['webrtc.offer']);
    return true;
  }

  async drain(maxRounds = 600): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      await settle();
      let any = false;
      while (this.deliverOne()) any = true;
      if (!any) {
        await settle();
        if (this.queue.length === 0) return;
      }
    }
    throw new Error('mesh did not quiesce');
  }

  /** Moves every PC that finished negotiating to `connected`. */
  connectAll(): void {
    for (const node of this.nodes.values()) for (const pc of node.factory.created) if (!pc.closed && pc.iceConnectionState !== 'connected') pc.setIceState('connected');
  }

  pcs(node: Node): FakePeerConnection[] {
    return node.factory.created;
  }
  instrument(node: Node): void {
    for (const pc of node.factory.created) instrumentAll(pc);
  }
  get queued(): number {
    return this.queue.length;
  }
}

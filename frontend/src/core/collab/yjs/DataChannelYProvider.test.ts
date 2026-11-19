import { afterEach, describe, expect, it } from 'vitest';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { FakeClock } from '../../webrtc/testing/FakePeerConnection';
import {
  DataChannelYProvider,
  FRAME_MAX_BYTES,
  MAX_CLIENTS_PER_PEER,
  MAX_REASSEMBLIES_PER_PEER,
  MESSAGE_FRAGMENT,
  RATE_FRAMES,
  RECV_CHUNK_MAX_BYTES,
  RESYNC_DELAY_MS,
  REASSEMBLY_TIMEOUT_MS,
  type YjsKind,
} from './DataChannelYProvider';
import { encodeAwarenessEntries, peerColor } from './awarenessGuard';
import { FakeYNet, seeded } from './testing/FakeYNet';

interface Node {
  id: string;
  doc: Y.Doc;
  awareness: Awareness;
  provider: DataChannelYProvider;
  text: () => string;
}

const live: Node[] = [];
afterEach(() => {
  for (const n of live.splice(0)) {
    n.provider.destroy();
    n.awareness.destroy();
    n.doc.destroy();
  }
});

function mk(net: FakeYNet, id: string, extra: Partial<ConstructorParameters<typeof DataChannelYProvider>[0]> = {}): Node {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const provider = new DataChannelYProvider({
    doc,
    docId: 'editor',
    transport: net.node(id),
    awareness,
    canWrite: () => true,
    nameOf: (p) => `name-${p}`,
    ...extra,
  });
  const n: Node = { id, doc, awareness, provider, text: () => doc.getText('t').toJSON() };
  live.push(n);
  return n;
}

const updateMsg = (u: Uint8Array): Uint8Array => {
  const e = encoding.createEncoder();
  syncProtocol.writeUpdate(e, u);
  return encoding.toUint8Array(e);
};

describe('sync', () => {
  it('a late joiner receives the document from the peer that opens the channel (step 1 / step 2)', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    a.doc.getText('t').insert(0, 'hello world');
    const b = mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    expect(b.text()).toBe('hello world');
    // then incremental updates in both directions
    b.doc.getText('t').insert(0, '>> ');
    net.flush();
    expect(a.text()).toBe('>> hello world');
  });

  it('three peers typing together converge whatever the interleaving between links', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const net = new FakeYNet();
      const nodes = ['A', 'B', 'C'].map((id) => mk(net, id));
      net.connect('A', 'B');
      net.connect('B', 'C');
      net.connect('A', 'C');
      net.flush();
      const rnd = seeded(seed);
      for (let step = 0; step < 40; step++) {
        const n = nodes[Math.floor(rnd() * 3)] as Node;
        const t = n.doc.getText('t');
        if (rnd() < 0.2 && t.length > 0) t.delete(Math.floor(rnd() * t.length), 1);
        else t.insert(Math.floor(rnd() * (t.length + 1)), `${n.id}${String(step % 10)}`);
        if (rnd() < 0.3) {
          // deliver a few frames in a random link order before more typing
          let budget = 3;
          net.flush((links) => (budget-- > 0 ? Math.floor(rnd() * links.length) : 0));
        }
      }
      net.flush((links) => Math.floor(rnd() * links.length));
      expect(nodes[1]?.text()).toBe(nodes[0]?.text());
      expect(nodes[2]?.text()).toBe(nodes[0]?.text());
      expect(nodes[0]?.text().length).toBeGreaterThan(0);
      for (const n of nodes.splice(0)) {
        n.provider.destroy();
        n.awareness.destroy();
        n.doc.destroy();
      }
      live.length = 0;
    }
  });

  it('a peer that joins late converges with edits made while its channels were still opening', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    const b = mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    a.doc.getText('t').insert(0, 'one');
    const c = mk(net, 'C');
    net.connect('A', 'C');
    b.doc.getText('t').insert(0, 'two');
    net.connect('B', 'C');
    net.flush();
    expect(c.text()).toBe(a.text());
    expect(b.text()).toBe(a.text());
  });

  it('does not rebroadcast what it applied from a peer, and ignores frames for another docId', () => {
    const net = new FakeYNet();
    mk(net, 'A');
    const b = mk(net, 'B');
    mk(net, 'C');
    net.connect('A', 'B');
    net.connect('B', 'C');
    net.flush();
    net.sent.length = 0;
    const src = new Y.Doc();
    src.getText('t').insert(0, 'x');
    net.node('B').inject('A', 'update', 'other-doc', updateMsg(Y.encodeStateAsUpdate(src)));
    expect(b.text()).toBe('');
    net.node('B').inject('A', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(src)));
    expect(b.text()).toBe('x');
    expect(net.sent.filter((s) => s.kind === 'update')).toHaveLength(0);
  });
});

describe('fragmentation', () => {
  const big = (n: number): string => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 3)) % 26))).join('');

  it('splits an update above 16 KiB into frames that fit, and reassembles it', () => {
    const net = new FakeYNet();
    net.maxMessageSize = FRAME_MAX_BYTES;
    const a = mk(net, 'A');
    const b = mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    net.sent.length = 0;
    const text = big(100_000);
    a.doc.getText('t').insert(0, text);
    net.flush();
    expect(b.text()).toBe(text);
    const frames = net.sent.filter((s) => s.from === 'A' && s.kind === 'update');
    expect(frames.length).toBeGreaterThan(5);
    for (const f of net.sent) expect(f.bytes).toBeLessThanOrEqual(FRAME_MAX_BYTES);
    expect(b.provider.pendingReassemblies).toBe(0);
  });

  it('the late joiner gets a large document through fragmented step 2', () => {
    const net = new FakeYNet();
    net.maxMessageSize = FRAME_MAX_BYTES;
    const a = mk(net, 'A');
    a.doc.getText('t').insert(0, big(70_000));
    const b = mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    expect(b.text()).toBe(a.text());
    expect(net.sent.some((s) => s.kind === 'sync' && s.from === 'A' && s.bytes > 1000)).toBe(true);
  });

  const fragFrame = (kind: 0 | 1, fid: number, i: number, n: number, chunk: Uint8Array): Uint8Array => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MESSAGE_FRAGMENT);
    encoding.writeVarUint(e, kind);
    encoding.writeVarUint(e, fid);
    encoding.writeVarUint(e, i);
    encoding.writeVarUint(e, n);
    encoding.writeVarUint8Array(e, chunk);
    return encoding.toUint8Array(e);
  };

  it('bounds partial messages: count per peer, timeout, closed channel, gaps and chunk size', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    const node = net.node('A');
    const part = new Uint8Array(100);
    for (let fid = 1; fid <= MAX_REASSEMBLIES_PER_PEER + 3; fid++) node.inject('X', 'update', 'editor', fragFrame(1, fid, 0, 3, part));
    expect(a.provider.pendingReassemblies).toBe(MAX_REASSEMBLIES_PER_PEER);
    expect(a.provider.stats.fragmentsDropped).toBe(3);
    // timeout
    clock.advance(REASSEMBLY_TIMEOUT_MS + 1);
    expect(a.provider.pendingReassemblies).toBe(0);
    clock.advance(RESYNC_DELAY_MS + 1); // the resync the loss scheduled
    expect(clock.pending).toBe(0);
    // closed channel discards partials
    node.inject('X', 'update', 'editor', fragFrame(1, 10, 0, 3, part));
    expect(a.provider.pendingReassemblies).toBe(1);
    net.disconnect('A', 'X');
    expect(a.provider.pendingReassemblies).toBe(0);
    expect(clock.pending).toBe(0);
    // a gap (i=2 after i=0) drops the reassembly
    net.connect('A', 'X');
    node.inject('X', 'update', 'editor', fragFrame(1, 11, 0, 3, part));
    node.inject('X', 'update', 'editor', fragFrame(1, 11, 2, 3, part));
    expect(a.provider.pendingReassemblies).toBe(0);
    // a chunk above the frame budget, a fragment of the wrong kind, an impossible n
    const before = a.provider.stats.malformed;
    node.inject('X', 'update', 'editor', fragFrame(1, 12, 0, 3, new Uint8Array(RECV_CHUNK_MAX_BYTES + 1)));
    node.inject('X', 'sync', 'editor', fragFrame(1, 13, 0, 3, part));
    node.inject('X', 'update', 'editor', fragFrame(1, 14, 0, 100_000, part));
    node.inject('X', 'update', 'editor', fragFrame(1, 15, 0, 1, part));
    expect(a.provider.stats.malformed).toBe(before + 4);
    expect(a.provider.pendingReassemblies).toBe(0);
  });

  it('refuses a reassembly that grows past the message limit, and a fragment inside a fragment', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    const node = net.node('A');
    const chunk = new Uint8Array(FRAME_MAX_BYTES).fill(1);
    const n = 400; // 400 * 16 KiB > 4 MiB
    let i = 0;
    for (; i < n; i++) {
      clock.advance(50);
      node.inject('X', 'update', 'editor', fragFrame(1, 1, i, n, chunk));
      if (a.provider.pendingReassemblies === 0) break;
    }
    expect(i).toBeLessThan(n);
    expect(a.provider.stats.fragmentsDropped).toBeGreaterThan(0);
    // inner message starts with the fragment marker
    const inner = fragFrame(1, 9, 0, 2, new Uint8Array(4));
    node.inject('X', 'update', 'editor', fragFrame(1, 2, 0, 2, inner.subarray(0, 3)));
    node.inject('X', 'update', 'editor', fragFrame(1, 2, 1, 2, inner.subarray(3)));
    expect(a.provider.stats.malformed).toBeGreaterThan(0);
    expect(a.provider.pendingReassemblies).toBe(0);
  });

  it('rejects locally an update above 4 MiB (counted, no exception)', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    const bytes = new Uint8Array(5 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 3) bytes[i] = (i * 31) & 255; // not compressible away: a Y.Doc update of raw text
    a.doc.getText('t').insert(0, 'z'.repeat(10));
    // a message that big cannot come from a normal edit: exercise the guard through a Y.Map blob
    a.doc.getMap('m').set('blob', bytes);
    expect(a.provider.stats.oversized).toBe(1);
  });
});

describe('hostile peers', () => {
  it('drops malformed, truncated, mismatched and random frames without throwing', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    net.connect('A', 'X');
    const node = net.node('A');
    const rnd = seeded(99);
    const kinds: YjsKind[] = ['sync', 'update', 'awareness'];
    for (let i = 0; i < 300; i++) {
      const len = Math.floor(rnd() * 64);
      const data = Uint8Array.from({ length: len }, () => Math.floor(rnd() * 256));
      expect(() => {
        node.inject('X', kinds[i % 3] as YjsKind, 'editor', data);
      }).not.toThrow();
    }
    // kind/type mismatch: an update message on the sync kind
    const before = a.provider.stats.malformed;
    node.inject('X', 'sync', 'editor', updateMsg(new Uint8Array([0, 0])));
    expect(a.provider.stats.malformed).toBe(before + 1);
    expect(a.text()).toBe('');
    // a valid frame still works afterwards
    const src = new Y.Doc();
    src.getText('t').insert(0, 'ok');
    node.inject('X', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(src)));
    expect(a.text()).toBe('ok');
  });

  it('rate-limits a burst per peer and counts it, without affecting another peer', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    net.connect('A', 'Y');
    const node = net.node('A');
    const src = new Y.Doc();
    src.getText('t').insert(0, 'x');
    const msg = updateMsg(Y.encodeStateAsUpdate(src));
    for (let i = 0; i < RATE_FRAMES.burst + 200; i++) node.inject('X', 'update', 'editor', msg);
    expect(a.provider.stats.rateLimited).toBeGreaterThanOrEqual(190);
    const y = new Y.Doc();
    y.getText('u').insert(0, 'y');
    node.inject('Y', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(y)));
    expect(a.doc.getText('u').toJSON()).toBe('y');
    // tokens come back with time
    clock.advance(2000);
    const before = a.provider.stats.rateLimited;
    node.inject('X', 'update', 'editor', msg);
    expect(a.provider.stats.rateLimited).toBe(before);
  });

  it('stops applying once the document passes its size limit, and says so once', () => {
    const net = new FakeYNet();
    const limits: string[] = [];
    const a = mk(net, 'A', {
      maxDocBytes: 2000,
      onLimitChange: (r) => {
        limits.push(r ? 'reached' : 'cleared');
      },
    });
    net.connect('A', 'X');
    const node = net.node('A');
    const send = (text: string, name: string): void => {
      const d = new Y.Doc();
      d.getText(name).insert(0, text);
      node.inject('X', 'sync', 'editor', (() => {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
        encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(d));
        return encoding.toUint8Array(e);
      })());
    };
    send('a'.repeat(1500), 't1');
    expect(a.provider.limitReached).toBe(false);
    send('b'.repeat(1500), 't2');
    expect(a.provider.limitReached).toBe(true);
    send('c', 't3');
    send('d', 't4');
    expect(a.doc.getText('t3').toJSON()).toBe('');
    expect(a.provider.stats.docTooLarge).toBe(2);
    expect(limits).toEqual(['reached']);
  });

  it('refuses writes when canWrite says no (read frames still answered)', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A', { canWrite: (p) => p === 'P' });
    a.doc.getText('t').insert(0, 'mine');
    net.connect('A', 'X');
    net.connect('A', 'P');
    net.flush();
    const src = new Y.Doc();
    src.getText('t').insert(0, 'evil');
    net.node('A').inject('X', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(src)));
    expect(a.text()).toBe('mine');
    expect(a.provider.stats.denied).toBeGreaterThan(0);
    // X's step 1 gets answered
    net.sent.length = 0;
    const e = encoding.createEncoder();
    syncProtocol.writeSyncStep1(e, new Y.Doc());
    net.node('A').inject('X', 'sync', 'editor', encoding.toUint8Array(e));
    expect(net.sent.some((s) => s.to === 'X' && s.kind === 'sync')).toBe(true);
  });

  it('a failing send never becomes an unhandled rejection', async () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    net.node('A').failSends = true;
    a.doc.getText('t').insert(0, 'x');
    await Promise.resolve();
    await Promise.resolve();
    expect(a.provider.stats.sendFailed).toBeGreaterThan(0);
  });
});

describe('awareness', () => {
  const entry = (clientID: number, clock: number, state: unknown) => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, clientID);
    encoding.writeVarUint(e, clock);
    encoding.writeVarString(e, JSON.stringify(state));
    return encoding.toUint8Array(e);
  };
  type St = { user: { name: string; color: string }; cursor?: { anchor: Record<string, unknown> } };
  const remote = (aw: Awareness): St[] => [...aw.getStates().entries()].filter(([id]) => id !== aw.clientID).map(([, st]) => st as St);

  it('shows the attested name as text, derives the colour, and ignores what the peer sent', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    net.connect('A', 'X');
    net.node('A').inject('X', 'awareness', 'editor', entry(4242, 1, { user: { name: '<img src=x onerror=alert(1)>', color: 'url(javascript:alert(1))' } }));
    const st = remote(a.awareness)[0] as St;
    expect(st.user.name).toBe('name-X');
    expect(st.user.color).toBe(peerColor('X'));
    expect(st.user.color).toMatch(/^hsl\(\d{1,3} 62% 56%\)$/);
  });

  it('normalises an offered name when there is no attested one', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A', { nameOf: () => undefined });
    net.connect('A', 'X');
    net.node('A').inject('X', 'awareness', 'editor', entry(7, 1, { user: { name: 'Zoe\u202e\u0000  ' } }));
    expect((remote(a.awareness)[0] as St).user.name).toBe('Zoe');
  });

  it('a peer cannot touch our state nor another peer entry, even claiming the same client id', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    a.awareness.setLocalState({ user: { name: 'me', color: 'x' } });
    net.connect('A', 'X');
    net.connect('A', 'Y');
    const node = net.node('A');
    node.inject('X', 'awareness', 'editor', entry(a.awareness.clientID, 9999, { user: { name: 'fake' } }));
    expect((a.awareness.getLocalState() as St).user.name).toBe('me');
    // X claims 5 first, then Y (the real owner of a client with that id) claims it too: both live, side by side
    node.inject('X', 'awareness', 'editor', entry(5, 1, { user: {} }));
    node.inject('Y', 'awareness', 'editor', entry(5, 1, { user: {} }));
    expect(remote(a.awareness).map((s) => s.user.name).sort()).toEqual(['name-X', 'name-X', 'name-Y']); // (X's first is its claim on OUR id: a separate entry)
    // a null from Y removes only Y's entry; X's cursor cannot be hidden by anybody else
    node.inject('Y', 'awareness', 'editor', entry(5, 2, null));
    expect(remote(a.awareness).map((s) => s.user.name)).toEqual(['name-X', 'name-X']);
    // the id is free again: Y can come back
    node.inject('Y', 'awareness', 'editor', entry(5, 3, { user: {} }));
    expect(remote(a.awareness)).toHaveLength(3);
    // a null for an id nobody claimed does nothing; the per-peer cap holds
    node.inject('X', 'awareness', 'editor', entry(99, 1, null));
    for (let c = 100; c < 100 + MAX_CLIENTS_PER_PEER + 5; c++) node.inject('X', 'awareness', 'editor', entry(c, 1, { user: {} }));
    expect(remote(a.awareness).filter((s) => s.user.name === 'name-X').length).toBeLessThanOrEqual(MAX_CLIENTS_PER_PEER);
    expect(a.provider.stats.awarenessRejected).toBeGreaterThan(0);
    // closing X's channel frees all of X's entries and none of Y's
    net.disconnect('A', 'X');
    expect(remote(a.awareness).map((s) => s.user.name)).toEqual(['name-Y']);
  });

  it('rejects malformed, oversized and non-object states', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    net.connect('A', 'X');
    const node = net.node('A');
    node.inject('X', 'awareness', 'editor', new Uint8Array([200, 1, 2]));
    node.inject('X', 'awareness', 'editor', entry(31, 1, 'a string'));
    node.inject('X', 'awareness', 'editor', entry(32, 1, { user: { name: 'x'.repeat(5000) } }));
    expect(remote(a.awareness)).toHaveLength(0);
    // a cursor keeps only the relative-position fields
    node.inject('X', 'awareness', 'editor', entry(33, 1, { user: {}, cursor: { anchor: { type: { client: 1, clock: 2 }, tname: 'default', item: null, assoc: 0, evil: '<script>' }, head: { type: null, tname: null, item: { client: 1, clock: 3 }, assoc: -1 } } }));
    const cur = (remote(a.awareness)[0] as St).cursor as { anchor: Record<string, unknown> };
    expect(Object.keys(cur.anchor).sort()).toEqual(['assoc', 'item', 'tname', 'type']);
  });

  it('removes the awareness of a peer whose channel closes or who leaves, and accepts it again on reconnect', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    const b = mk(net, 'B');
    a.awareness.setLocalState({ user: { name: 'a', color: 'x' } });
    b.awareness.setLocalState({ user: { name: 'b', color: 'x' } });
    net.connect('A', 'B');
    net.flush();
    expect(remote(a.awareness)).toHaveLength(1);
    net.disconnect('A', 'B');
    expect(remote(a.awareness)).toHaveLength(0);
    net.connect('A', 'B');
    net.flush();
    expect(remote(a.awareness)).toHaveLength(1);
    a.provider.peerGone('B');
    expect(remote(a.awareness)).toHaveLength(0);
  });

  it('announces the removal of the local state when it is cleared', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A');
    const b = mk(net, 'B');
    a.awareness.setLocalState({ user: { name: 'a', color: 'x' } });
    net.connect('A', 'B');
    net.flush();
    expect(remote(b.awareness)).toHaveLength(1);
    a.awareness.setLocalState(null);
    net.flush();
    expect(remote(b.awareness)).toHaveLength(0);
    expect(encodeAwarenessUpdate(a.awareness, [a.awareness.clientID]).length).toBeGreaterThan(0);
    expect(encodeAwarenessEntries([]).length).toBe(1);
    expect(decoding.createDecoder(new Uint8Array([0]))).toBeDefined();
  });
});

describe('lifecycle', () => {
  it('destroy detaches every listener, clears timers and stops sending', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    const node = net.node('A');
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MESSAGE_FRAGMENT);
    encoding.writeVarUint(e, 1);
    for (const v of [1, 0, 3]) encoding.writeVarUint(e, v);
    encoding.writeVarUint8Array(e, new Uint8Array(10));
    node.inject('X', 'update', 'editor', encoding.toUint8Array(e));
    expect(clock.pending).toBe(1);
    a.provider.destroy();
    expect(clock.pending).toBe(0);
    expect(node.frameHandlers.size).toBe(0);
    expect(node.eventHandlers.size).toBe(0);
    net.sent.length = 0;
    a.doc.getText('t').insert(0, 'after');
    expect(net.sent).toHaveLength(0);
    a.provider.destroy(); // idempotent
  });
});

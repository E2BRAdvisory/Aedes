import { afterEach, describe, expect, it } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { FakeClock } from '../../webrtc/testing/FakePeerConnection';
import { DataChannelYProvider, DEFAULT_MAX_DOC_BYTES } from './DataChannelYProvider';
import { FakeYNet } from './testing/FakeYNet';

interface P {
  doc: Y.Doc;
  provider: DataChannelYProvider;
  t1: Y.Text;
  t2: Y.Text;
  rejected: () => number;
  peerOverflow: () => boolean;
  limit: () => boolean;
}
const live: P[] = [];
afterEach(() => {
  for (const p of live.splice(0)) {
    p.provider.destroy();
    p.doc.destroy();
  }
});

function mk(net: FakeYNet, id: string, clock: FakeClock, privileged = false, maxDocBytes?: number): P {
  const doc = new Y.Doc();
  const t1 = doc.getText('t1');
  const t2 = doc.getText('t2');
  let rejected = 0;
  let peerOv = false;
  let limit = false;
  const provider = new DataChannelYProvider({
    doc,
    docId: 'editor',
    transport: net.node(id),
    canWrite: () => true,
    isPrivileged: () => privileged,
    clock,
    ...(maxDocBytes === undefined ? {} : { maxDocBytes }),
    undoScope: [t1, t2],
    onLocalRejected: () => {
      rejected++;
    },
    onPeerOverflowChange: (a) => {
      peerOv = a;
    },
    onLimitChange: (r) => {
      limit = r;
    },
  });
  const p = { doc, provider, t1, t2, rejected: () => rejected, peerOverflow: () => peerOv, limit: () => limit };
  live.push(p);
  return p;
}
const rounds = (clock: FakeClock, net: FakeYNet, n = 4): void => {
  for (let i = 0; i < n; i++) {
    clock.advance(1100);
    net.flush();
  }
};
const big = (n: number): string => 'abcdefgh'.repeat((n * 1024 * 1024) / 8);

describe('Q6: many writes up to and past the limit', () => {
  it('300 writes of 16 KiB: the ones over the limit are refused and warned, nothing diverges, undo stays empty', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock);
    const b = mk(net, 'B', clock);
    net.connect('A', 'B');
    net.flush();
    const chunk = 'x'.repeat(16 * 1024);
    for (let i = 0; i < 300; i++) {
      a.t1.insert(a.t1.length, chunk);
      clock.advance(100);
      net.flush();
    }
    rounds(clock, net);
    expect(a.rejected()).toBeGreaterThan(0);
    expect(a.t1.length).toBeLessThan(DEFAULT_MAX_DOC_BYTES);
    expect(b.t1.toJSON()).toBe(a.t1.toJSON());
    expect(b.limit()).toBe(false); // nothing was sent past the limit
    expect(a.provider.undoDepth).toBe(0);
    expect(Y.encodeStateAsUpdate(a.doc).byteLength).toBeLessThanOrEqual(DEFAULT_MAX_DOC_BYTES);
    // ~3 s on an idle machine (300 CRDT updates of 16 KiB through two providers): ten times that is the cap on a loaded runner
  }, 30_000);

  it('normal editing leaves the undo stack empty', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock);
    mk(net, 'B', clock);
    net.connect('A', 'B');
    for (let i = 0; i < 20; i++) a.t1.insert(0, 'x');
    expect(a.provider.undoDepth).toBe(0);
  });
});

describe('Q7: two peers pass the limit together', () => {
  it('the late joiner is warned, a clear by a non-presenter unblocks everybody, all converge and later writes arrive', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock);
    const b = mk(net, 'B', clock);
    net.connect('A', 'B');
    net.flush();
    a.t1.insert(0, big(2.5));
    b.t2.insert(0, big(2.5));
    rounds(clock, net, 2);
    expect(a.limit()).toBe(true);
    expect(b.limit()).toBe(true);
    const c = mk(net, 'C', clock);
    net.connect('A', 'C');
    net.connect('B', 'C');
    rounds(clock, net, 2);
    expect(c.peerOverflow()).toBe(true); // told, not left with an empty document in silence
    expect(c.t1.length + c.t2.length).toBe(0);
    // a non-presenter clears: a deletion applies even over the limit, on both sides
    b.doc.transact(() => {
      b.t1.delete(0, b.t1.length);
      b.t2.delete(0, b.t2.length);
    });
    rounds(clock, net, 5);
    expect(a.limit()).toBe(false);
    expect(b.limit()).toBe(false);
    expect(c.peerOverflow()).toBe(false);
    for (const p of [a, b, c]) expect(p.t1.length + p.t2.length).toBe(0);
    c.t1.insert(0, 'after');
    net.flush();
    expect(a.t1.toJSON()).toBe('after');
    expect(b.t1.toJSON()).toBe('after');
  });
});

describe('a state too large for one message', () => {
  it('turns the holder to overflow and tells the joiner (step 2 is never dropped in silence)', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock);
    // a document that grew past one message through updates that bypass every check (no size check has run since)
    const src = new Y.Doc();
    src.getText('t1').insert(0, big(2.2));
    src.getText('t2').insert(0, big(2.2));
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(src), a.provider.remoteOrigin);
    expect(a.limit()).toBe(false);
    // B is a bare peer: it asks for the state and never answers, so nothing else can run the size check
    net.connect('A', 'B');
    const e = encoding.createEncoder();
    syncProtocol.writeSyncStep1(e, new Y.Doc());
    net.sent.length = 0;
    net.node('A').inject('B', 'sync', 'editor', encoding.toUint8Array(e));
    expect(a.provider.stats.oversized).toBeGreaterThan(0);
    expect(a.limit()).toBe(true);
    // the joiner got the small signal (one byte of y-protocols payload), not nothing
    expect(net.sent.some((x) => x.from === 'A' && x.to === 'B' && x.kind === 'sync' && x.bytes === 3 + 'editor'.length + 1)).toBe(true);
  });
});

/** An update with no struct and a delete set of `n` clients that do not exist here (about 7 bytes each). */
function junkDeleteSet(n: number, base = 1_000_000): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0); // no structs
  encoding.writeVarUint(e, n);
  for (let i = 0; i < n; i++) {
    encoding.writeVarUint(e, base + i);
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, 0);
    encoding.writeVarUint(e, 1);
  }
  return encoding.toUint8Array(e);
}
const updateMsg = (u: Uint8Array): Uint8Array => {
  const e = encoding.createEncoder();
  syncProtocol.writeUpdate(e, u);
  return encoding.toUint8Array(e);
};

describe('Q10: delete sets on state that does not exist', () => {
  function overflowed(privilegedH: boolean): { a: P; net: FakeYNet; clock: FakeClock; src: Y.Doc } {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const doc = new Y.Doc();
    const t1 = doc.getText('t1');
    const t2 = doc.getText('t2');
    const provider = new DataChannelYProvider({
      doc,
      docId: 'editor',
      transport: net.node('A'),
      canWrite: () => true,
      isPrivileged: (p) => p === 'P' || (privilegedH && p === 'H'),
      clock,
      undoScope: [t1, t2],
    });
    const a: P = { doc, provider, t1, t2, rejected: () => 0, peerOverflow: () => false, limit: () => provider.limitReached };
    live.push(a);
    net.connect('A', 'P');
    net.connect('A', 'H');
    const src = new Y.Doc();
    for (const name of ['t1', 't2']) {
      const sv = Y.encodeStateVector(src);
      src.getText(name).insert(0, big(2.6));
      clock.advance(2000); // the byte bucket refills
      net.node('A').inject('P', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(src, sv)));
    }
    expect(a.provider.limitReached).toBe(true);
    return { a, net, clock, src };
  }

  for (const privileged of [false, true]) {
    it(`30 updates of ~1 MB with 150000 fictitious clients (${privileged ? 'a presenter' : 'a guest'}): the document never passes the ceiling and a real clear recovers`, () => {
      const { a, clock, src, net } = overflowed(privileged);
      const junk = updateMsg(junkDeleteSet(150_000));
      expect(junk.byteLength).toBeGreaterThan(900_000);
      for (let i = 0; i < 30; i++) {
        clock.advance(1000);
        net.node('A').inject('H', 'update', 'editor', junk);
        expect(Y.encodeStateAsUpdate(a.doc).byteLength).toBeLessThanOrEqual(2 * DEFAULT_MAX_DOC_BYTES);
      }
      if (!privileged) expect(a.provider.stats.docTooLarge).toBeGreaterThan(0); // a presenter's junk is applied, then dropped as pending data
      // a legitimate clear of real content still applies and brings the document under the limit
      const sv = Y.encodeStateVector(src);
      src.getText('t1').delete(0, src.getText('t1').length);
      src.getText('t2').delete(0, src.getText('t2').length);
      clock.advance(2000);
      net.node('A').inject('P', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(src, sv)));
      expect(a.t1.length + a.t2.length).toBe(0);
      expect(a.provider.limitReached).toBe(false);
    }, 60_000);
  }

  it('a presenter cannot grow an over-limit document past the ceiling either (checked before applying)', () => {
    const { a, net, clock } = overflowed(false);
    const before = Y.encodeStateAsUpdate(a.doc).byteLength;
    const grow = new Y.Doc();
    grow.getText('t3').insert(0, big(3.5));
    clock.advance(2000);
    net.node('A').inject('P', 'update', 'editor', updateMsg(Y.encodeStateAsUpdate(grow)));
    expect(a.provider.stats.docTooLarge).toBe(1);
    expect(Y.encodeStateAsUpdate(a.doc).byteLength).toBe(before);
  });

  it('a delete set that reaches past the known state is not a deletion: refused in overflow from a guest, a real range still passes', () => {
    const { a, net, src } = overflowed(false);
    // 1 char of the real content and one range that goes 1 clock past what exists
    const known = Y.getState(a.doc.store, src.clientID);
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 0);
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, src.clientID);
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, known - 5);
    encoding.writeVarUint(e, 6); // 1 past the end
    const before = a.provider.stats.docTooLarge;
    net.node('A').inject('H', 'update', 'editor', updateMsg(encoding.toUint8Array(e)));
    expect(a.provider.stats.docTooLarge).toBe(before + 1);
    const ok = encoding.createEncoder();
    encoding.writeVarUint(ok, 0);
    encoding.writeVarUint(ok, 1);
    encoding.writeVarUint(ok, src.clientID);
    encoding.writeVarUint(ok, 1);
    encoding.writeVarUint(ok, known - 5);
    encoding.writeVarUint(ok, 5);
    net.node('A').inject('H', 'update', 'editor', updateMsg(encoding.toUint8Array(ok)));
    expect(a.provider.stats.docTooLarge).toBe(before + 1); // accepted: no new refusal
  });
});

describe('the undo manager does not capture what comes from a peer', () => {
  it('a remote transaction (plain-object origin) leaves the undo stack empty', () => {
    const net = new FakeYNet();
    const a = mk(net, 'A', new FakeClock());
    const src = new Y.Doc();
    src.getText('t1').insert(0, 'from a peer');
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(src), a.provider.remoteOrigin);
    expect(a.t1.toJSON()).toBe('from a peer');
    expect(a.provider.undoDepth).toBe(0);
  });
});

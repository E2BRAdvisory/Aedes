// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { FakeClock } from '../../webrtc/testing/FakePeerConnection';
import { DataChannelYProvider, MAX_PENDING_BYTES } from './DataChannelYProvider';
import { FakeYNet } from './testing/FakeYNet';

interface P {
  doc: Y.Doc;
  provider: DataChannelYProvider;
  t1: Y.Text;
  t2: Y.Text;
  rejected: () => number;
  limit: () => boolean;
}
const live: P[] = [];
afterEach(() => {
  for (const p of live.splice(0)) {
    p.provider.destroy();
    p.doc.destroy();
  }
});

function mk(net: FakeYNet, id: string, clock: FakeClock, opts: { max?: number; priv?: string[] } = {}): P {
  const doc = new Y.Doc();
  const t1 = doc.getText('t1');
  const t2 = doc.getText('t2');
  let rejected = 0;
  const provider = new DataChannelYProvider({
    doc,
    docId: 'editor',
    transport: net.node(id),
    canWrite: () => true,
    isPrivileged: (p) => opts.priv?.includes(p) === true,
    clock,
    undoScope: [t1, t2],
    ...(opts.max === undefined ? {} : { maxDocBytes: opts.max }),
    onLocalRejected: () => {
      rejected++;
    },
  });
  const p = { doc, provider, t1, t2, rejected: () => rejected, limit: () => provider.limitReached };
  live.push(p);
  return p;
}
const rounds = (clock: FakeClock, net: FakeYNet, n = 4): void => {
  for (let i = 0; i < n; i++) {
    clock.advance(1100);
    net.flush();
  }
};
const msg = (u: Uint8Array): Uint8Array => {
  const e = encoding.createEncoder();
  syncProtocol.writeUpdate(e, u);
  return encoding.toUint8Array(e);
};
function junkDeleteSet(n: number, base = 1_000_000): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0);
  encoding.writeVarUint(e, n);
  for (let i = 0; i < n; i++) {
    encoding.writeVarUint(e, base + i);
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, 0);
    encoding.writeVarUint(e, 1);
  }
  return encoding.toUint8Array(e);
}
/** An update that depends on one that never arrived (it parks as pending structs). */
function gapUpdate(chars: number): Uint8Array {
  const src = new Y.Doc();
  src.getText('t1').insert(0, 'x');
  const sv = Y.encodeStateVector(src);
  src.getText('t1').insert(1, 'y'.repeat(chars));
  return Y.encodeStateAsUpdate(src, sv);
}

describe('Q14: hostile delete sets outside the overflow', () => {
  it('are refused at admission: nothing pending, no re-encode of the document per message, honest edits keep flowing', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const r = mk(net, 'R', clock);
    const b = mk(net, 'B', clock);
    net.connect('R', 'B');
    net.connect('R', 'H');
    net.flush();
    r.t1.insert(0, 'honest');
    net.flush();
    const junk = msg(junkDeleteSet(50_000)); // about 350 KB
    expect(junk.byteLength).toBeGreaterThan(300_000);
    const measuredBefore = r.provider.stats.measured;
    for (let i = 0; i < 20; i++) {
      clock.advance(1000);
      net.node('R').inject('H', 'update', 'editor', junk);
      expect(r.doc.store.pendingDs).toBeNull();
    }
    expect(r.provider.stats.invalid).toBe(20);
    expect(r.provider.stats.measured).toBe(measuredBefore); // a refused message costs a decode, not a measurement
    expect(Y.encodeStateAsUpdate(r.doc).byteLength).toBeLessThan(1000);
    r.t1.insert(0, 'R-edit ');
    b.t2.insert(0, 'B-edit');
    rounds(clock, net);
    expect(r.rejected()).toBe(0);
    expect(b.rejected()).toBe(0);
    expect(b.t1.toJSON()).toBe(r.t1.toJSON());
    expect(r.t2.toJSON()).toBe('B-edit');
  });

  it('an update that carries both structs and the deletion of its own structs is not refused', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const r = mk(net, 'R', clock);
    net.connect('R', 'H');
    const src = new Y.Doc();
    src.transact(() => {
      src.getText('t1').insert(0, 'abcdef');
      src.getText('t1').delete(1, 2);
    });
    net.node('R').inject('H', 'update', 'editor', msg(Y.encodeStateAsUpdate(src)));
    expect(r.provider.stats.invalid).toBe(0);
    expect(r.t1.toJSON()).toBe('adef');
  });

  it('pending structs are capped; beyond the cap they are dropped and a resync is asked', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const r = mk(net, 'R', clock);
    net.connect('R', 'H');
    net.flush();
    net.sent.length = 0;
    net.node('R').inject('H', 'update', 'editor', msg(gapUpdate(MAX_PENDING_BYTES + 50_000)));
    expect(r.doc.store.pendingStructs).toBeNull();
    expect(r.provider.stats.pendingDropped).toBe(1);
    clock.advance(1100);
    expect(net.sent.some((s) => s.from === 'R' && s.to === 'H' && s.kind === 'sync')).toBe(true);
    // under the cap they stay (an honest update that overtook another)
    net.node('R').inject('H', 'update', 'editor', msg(gapUpdate(1000)));
    expect(r.doc.store.pendingStructs).not.toBeNull();
  });
});

describe('unapplied data and the size limit', () => {
  it('PENDDROP: pending data that pushes the document over the limit is dropped, not counted as content', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock, { max: 2000 });
    net.connect('A', 'H');
    net.node('A').inject('H', 'update', 'editor', msg(gapUpdate(3000)));
    expect(a.provider.stats.pendingDropped).toBe(1);
    expect(a.doc.store.pendingStructs).toBeNull();
    expect(a.limit()).toBe(false);
  });

  it('an honest local change is not refused because of unapplied remote data (it is dropped first)', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', clock, { max: 4000 });
    net.connect('A', 'H');
    net.node('A').inject('H', 'update', 'editor', msg(gapUpdate(3000)));
    expect(a.doc.store.pendingStructs).not.toBeNull();
    a.t1.insert(0, 'z'.repeat(1500));
    expect(a.rejected()).toBe(0);
    expect(a.t1.length).toBe(1500);
    expect(a.doc.store.pendingStructs).toBeNull();
  });
});

describe('a clear at the ceiling, and reordered or lost frames near the limit', () => {
  it('a presenter takes the document to about twice the limit, then clears it with a few bytes: everybody leaves the limit and converges', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const max = 400_000;
    const p = mk(net, 'P', clock);
    const a = mk(net, 'A', clock, { max, priv: ['P'] });
    const b = mk(net, 'B', clock, { max, priv: ['P'] });
    net.connect('P', 'A');
    net.connect('P', 'B');
    net.connect('A', 'B');
    net.flush();
    p.t1.insert(0, 'a'.repeat(300_000));
    rounds(clock, net, 2);
    p.t2.insert(0, 'b'.repeat(300_000));
    rounds(clock, net, 2);
    p.t1.insert(p.t1.length, 'c'.repeat(150_000));
    rounds(clock, net, 2);
    expect(a.limit()).toBe(true);
    expect(b.limit()).toBe(true);
    expect(Y.encodeStateAsUpdate(a.doc).byteLength).toBeLessThanOrEqual(2 * max);
    p.doc.transact(() => {
      p.t1.delete(0, p.t1.length);
      p.t2.delete(0, p.t2.length);
    });
    rounds(clock, net, 5);
    expect(a.limit()).toBe(false);
    expect(b.limit()).toBe(false);
    for (const n of [p, a, b]) expect(n.t1.length + n.t2.length).toBe(0);
    p.t1.insert(0, 'after');
    net.flush();
    expect(a.t1.toJSON()).toBe('after');
    expect(b.t1.toJSON()).toBe('after');
  });

  it('two honest peers with reordered and lost frames near the limit converge after the resync', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const max = 2000;
    const a = mk(net, 'A', clock, { max });
    const b = mk(net, 'B', clock, { max });
    net.connect('A', 'B');
    net.flush();
    const src = new Y.Doc();
    const ups: Uint8Array[] = [];
    src.on('update', (u: Uint8Array) => ups.push(u));
    src.getText('t1').insert(0, 'p'.repeat(1200));
    src.getText('t1').insert(1200, ' world');
    src.getText('t1').delete(0, 1100);
    src.getText('t1').insert(src.getText('t1').length, ' end');
    for (const u of ups) Y.applyUpdate(a.doc, u, a.provider.remoteOrigin); // A holds the final state
    // B sees them reordered, with the first one lost: the delete overtakes its insert
    for (const i of [3, 2, 1]) net.node('B').inject('A', 'update', 'editor', msg(ups[i] as Uint8Array));
    expect(b.provider.stats.invalid + b.provider.stats.pendingDropped + (b.doc.store.pendingStructs === null ? 0 : 1)).toBeGreaterThan(0);
    rounds(clock, net, 5);
    expect(b.t1.toJSON()).toBe(a.t1.toJSON());
    expect(a.t1.toJSON()).toContain('end');
  });
});

describe('the one gate for remote data', () => {
  it('Y.applyUpdate on peer data appears once, in applyRemote, and y-protocols never applies anything itself', () => {
    const src = readFileSync(path.join(import.meta.dirname, 'DataChannelYProvider.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code.match(/Y\.applyUpdate\(/g)).toHaveLength(1);
    expect(code).not.toMatch(/readSyncMessage|readSyncStep2|readUpdate\(|applyUpdateV2/);
    const at = code.indexOf('Y.applyUpdate(');
    const start = code.indexOf('private applyRemote(');
    const nextMethod = code.indexOf('\n  private ', start + 10);
    expect(start).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(nextMethod);
    // every path that applies peer data goes through it: plain/step 2/reassembled (onMessage) and released from the lock buffer
    expect(code.match(/this\.applyRemote\(/g)).toHaveLength(2);
  });
});

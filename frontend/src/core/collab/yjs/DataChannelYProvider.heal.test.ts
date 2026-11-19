import { afterEach, describe, expect, it } from 'vitest';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { FakeClock } from '../../webrtc/testing/FakePeerConnection';
import { DataChannelYProvider, MAX_MESSAGE_BYTES, REASSEMBLY_TIMEOUT_MS, RESYNC_DELAY_MS, RESYNC_MAX_PER_WINDOW, type DataChannelYProviderOptions } from './DataChannelYProvider';
import { FakeYNet } from './testing/FakeYNet';

interface N {
  doc: Y.Doc;
  provider: DataChannelYProvider;
  text: () => string;
}
const live: N[] = [];
afterEach(() => {
  for (const n of live.splice(0)) {
    n.provider.destroy();
    n.doc.destroy();
  }
});
function mk(net: FakeYNet, id: string, extra: Partial<DataChannelYProviderOptions> = {}): N {
  const doc = new Y.Doc();
  const provider = new DataChannelYProvider({ doc, docId: 'editor', transport: net.node(id), awareness: new Awareness(doc), canWrite: () => true, ...extra });
  const n = { doc, provider, text: () => doc.getText('t').toJSON() };
  live.push(n);
  return n;
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};
const stepsFor = (clock: FakeClock, net: FakeYNet, rounds = 4): void => {
  for (let i = 0; i < rounds; i++) {
    clock.advance(RESYNC_DELAY_MS + 50);
    net.flush();
  }
};

describe('a lost frame heals through a resync', () => {
  it('600 small transactions: the receiver drops past its rate limit, then realigns', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    const b = mk(net, 'B', { clock });
    net.connect('A', 'B');
    net.flush();
    for (let i = 0; i < 600; i++) a.doc.getText('t').insert(a.doc.getText('t').length, 'x');
    net.flush();
    expect(b.provider.stats.rateLimited).toBeGreaterThan(0);
    expect(b.text().length).toBeLessThan(600);
    stepsFor(clock, net);
    expect(b.text()).toBe(a.text());
    expect(b.provider.stats.resyncs).toBeGreaterThan(0);
  });

  it('a failed send is followed by a resync once sending works again', async () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    const b = mk(net, 'B', { clock });
    net.connect('A', 'B');
    net.flush();
    net.node('A').failSends = true;
    a.doc.getText('t').insert(0, 'lost');
    a.doc.getText('t').insert(4, ' too');
    await settle();
    expect(a.provider.stats.sendFailed).toBeGreaterThan(0);
    net.node('A').failSends = false;
    stepsFor(clock, net);
    expect(b.text()).toBe('lost too');
  });

  it('a reassembly that times out schedules a resync', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    net.flush();
    const e = encoding.createEncoder();
    for (const v of [3, 1, 5, 0, 3]) encoding.writeVarUint(e, v);
    encoding.writeVarUint8Array(e, new Uint8Array(8));
    net.node('A').inject('X', 'update', 'editor', encoding.toUint8Array(e));
    net.sent.length = 0;
    clock.advance(REASSEMBLY_TIMEOUT_MS + 1);
    clock.advance(RESYNC_DELAY_MS + 1);
    expect(net.sent.some((s) => s.from === 'A' && s.to === 'X' && s.kind === 'sync')).toBe(true);
    expect(a.provider.stats.fragmentsDropped).toBe(1);
  });

  it('pending structs (an update that depends on a missing one) trigger a resync, capped per window', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const a = mk(net, 'A', { clock });
    net.connect('A', 'X');
    net.flush();
    const src = new Y.Doc();
    src.getText('t').insert(0, 'one');
    const first = Y.encodeStateAsUpdate(src);
    const sv = Y.encodeStateVector(src);
    src.getText('t').insert(3, 'two');
    const second = Y.encodeStateAsUpdate(src, sv);
    expect(first.length).toBeGreaterThan(0);
    const msg = (u: Uint8Array): Uint8Array => {
      const e = encoding.createEncoder();
      syncProtocol.writeUpdate(e, u);
      return encoding.toUint8Array(e);
    };
    net.sent.length = 0;
    net.node('A').inject('X', 'update', 'editor', msg(second)); // the first one never came
    clock.advance(RESYNC_DELAY_MS + 1);
    expect(net.sent.filter((s) => s.kind === 'sync' && s.to === 'X')).toHaveLength(1);
    // a storm of such updates cannot make a storm of resyncs
    for (let i = 0; i < 40; i++) {
      net.node('A').inject('X', 'update', 'editor', msg(second));
      clock.advance(RESYNC_DELAY_MS + 1);
    }
    expect(a.provider.stats.resyncs).toBeLessThanOrEqual(RESYNC_MAX_PER_WINDOW);
  });
});

describe('local limits', () => {
  it('a 4.5 MiB paste is undone locally, reported, and the next edits still reach the others', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    let rejected = 0;
    const doc = new Y.Doc();
    const text = doc.getText('t');
    const provider = new DataChannelYProvider({
      doc,
      docId: 'editor',
      transport: net.node('A'),
      canWrite: () => true,
      clock,
      undoScope: text,
      onLocalRejected: () => {
        rejected++;
      },
    });
    live.push({ doc, provider, text: () => text.toJSON() });
    const b = mk(net, 'B', { clock });
    net.connect('A', 'B');
    net.flush();
    text.insert(0, 'a'.repeat(4.5 * 1024 * 1024));
    expect(rejected).toBe(1);
    expect(Y.encodeStateAsUpdate(doc).byteLength).toBeLessThan(1000); // the undone paste leaves only tombstones
    expect(text.toJSON()).toBe('');
    expect(provider.stats.localRejected).toBe(1);
    text.insert(0, 'after');
    net.flush();
    stepsFor(clock, net); // the tombstones of the undone paste reach B through the resync
    expect(b.text()).toBe('after');
    expect(MAX_MESSAGE_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe('the whole state always fits one message', () => {
  const big = (n: number): string => 'abcdefgh'.repeat((n * 1024 * 1024) / 8);
  it('a third 1.6 MiB block is refused and the late joiner converges', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const doc = new Y.Doc();
    const text = doc.getText('t');
    let rejected = 0;
    const provider = new DataChannelYProvider({
      doc,
      docId: 'editor',
      transport: net.node('A'),
      canWrite: () => true,
      clock,
      undoScope: text,
      onLocalRejected: () => {
        rejected++;
      },
    });
    live.push({ doc, provider, text: () => text.toJSON() });
    for (let i = 0; i < 3; i++) text.insert(text.length, big(1.6));
    expect(rejected).toBe(1);
    expect(text.length).toBeLessThan(2 * 1.6 * 1024 * 1024 + 10);
    expect(provider.undoDepth).toBe(0);
    const c = mk(net, 'C', { clock });
    net.connect('A', 'C');
    net.flush();
    expect(c.text()).toBe(text.toJSON());
    expect(provider.stats.oversized).toBe(0);
  });

  it('two peers that exceed the limit together are told, not silently emptied', () => {
    const net = new FakeYNet();
    const states: boolean[] = [];
    const a = mk(net, 'A', { onLimitChange: (r) => void states.push(r) });
    const b = mk(net, 'B');
    net.connect('A', 'B');
    net.flush();
    a.doc.getText('t1').insert(0, big(2.5));
    b.doc.getText('t2').insert(0, big(2.5));
    net.flush();
    expect(a.provider.limitReached).toBe(true);
    expect(b.provider.limitReached).toBe(true);
    expect(states).toContain(true);
  });
});

describe('document size limit recovers', () => {
  it('fills up, refuses guests, a presenter clears it, everybody can write again and a late joiner syncs', () => {
    const net = new FakeYNet();
    const changes: boolean[] = [];
    const a = mk(net, 'A', {
      maxDocBytes: 2000,
      isPrivileged: (p) => p === 'P',
      onLimitChange: (r) => {
        changes.push(r);
      },
    });
    const p = mk(net, 'P');
    const x = mk(net, 'X');
    net.connect('A', 'P');
    net.connect('A', 'X');
    net.flush();
    p.doc.getText('t').insert(0, 'a'.repeat(1500));
    p.doc.getText('t').insert(1500, 'b'.repeat(1500));
    net.flush();
    expect(a.provider.limitReached).toBe(true);
    x.doc.getText('t').insert(0, 'guest');
    net.flush();
    expect(a.text()).not.toContain('guest');
    expect(a.provider.stats.docTooLarge).toBeGreaterThan(0);
    // a presenter cannot grow an over-limit document without bound either
    p.doc.getText('t').insert(0, 'c'.repeat(8000));
    net.flush();
    expect(a.text()).not.toContain('cccc');
    p.doc.getText('t').delete(0, 8000);
    net.flush();
    // the presenter's clear is applied even over the limit, and the size is recomputed
    p.doc.getText('t').delete(0, p.doc.getText('t').length);
    net.flush();
    expect(a.provider.limitReached).toBe(false);
    expect(changes).toEqual([true, false]);
    x.doc.getText('t').insert(0, 'again');
    net.flush();
    expect(a.text()).toContain('again');
    // a late joiner gets the document (step 2 is not refused for size)
    const l = mk(net, 'L', { maxDocBytes: 2000 });
    net.connect('A', 'L');
    net.flush();
    expect(l.text()).toBe(a.text());
  });
});

describe('fragment bytes on the wire (golden)', () => {
  it('pins the Aedes fragment extension of [02] 7.2.3', () => {
    const net = new FakeYNet();
    const doc = new Y.Doc();
    doc.clientID = 1;
    doc.getText('t').insert(0, 'abcdefghijklmnopqrstuvwxyz'.repeat(24));
    const provider = new DataChannelYProvider({ doc, docId: 'editor', transport: net.node('A'), canWrite: () => true, frameMaxBytes: 300, initialFid: 7 });
    live.push({ doc, provider, text: () => '' });
    const raw: Uint8Array[] = [];
    const node = net.node('A');
    const orig = node.send.bind(node);
    node.send = (peerId, kind, docId, data) => {
      raw.push(data);
      return orig(peerId, kind, docId, data);
    };
    net.connect('A', 'B');
    const e = encoding.createEncoder();
    syncProtocol.writeSyncStep1(e, new Y.Doc());
    node.inject('B', 'sync', 'editor', encoding.toUint8Array(e));
    const frags = raw.filter((d) => d[0] === 3);
    expect(frags).toHaveLength(3);
    const hex = (u: Uint8Array, n: number): string => [...u.subarray(0, n)].map((b) => b.toString(16).padStart(2, '0')).join('');
    // varUint 3 (fragment) | 00 (inner kind: sync) | 07 (fid) | i | 03 (n) | chunk length (varUint) | chunk...
    expect(hex(frags[0] as Uint8Array, 5)).toBe('0300070003');
    expect(hex(frags[1] as Uint8Array, 5)).toBe('0300070103');
    expect(hex(frags[2] as Uint8Array, 5)).toBe('0300070203');
    // the chunks, put together, are one y-protocols step 2: type 01, then the update as varUint8Array
    const parts = frags.map((f) => {
      const d = decoding.createDecoder(f);
      for (let i = 0; i < 5; i++) decoding.readVarUint(d);
      return decoding.readVarUint8Array(d);
    });
    const whole = Uint8Array.from(parts.flatMap((p) => [...p]));
    const d = decoding.createDecoder(whole);
    expect(decoding.readVarUint(d)).toBe(syncProtocol.messageYjsSyncStep2);
    const target = new Y.Doc();
    Y.applyUpdate(target, decoding.readVarUint8Array(d));
    expect(target.getText('t').toJSON()).toBe(doc.getText('t').toJSON());
    expect(frags.every((f) => f.byteLength + 3 + 'editor'.length <= 300)).toBe(true);
  });
});

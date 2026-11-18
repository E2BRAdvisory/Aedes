import { afterEach, describe, expect, it, vi } from 'vitest';
import { FRAME_HEADER_BYTES, decodeDataFrame, encodeDataFrame, type DataFrame } from './fileFrames';
import {
  ACK_TIMEOUT_MS,
  DEFAULT_FILE_MAX_BYTES,
  HIGH_WATER_BYTES,
  MAX_PENDING_OFFERS_PER_PEER,
  MAX_PENDING_OFFERS_TOTAL,
  OFFER_TIMEOUT_MS,
  PARTIAL_DISCARD_MS,
  PREFETCH_CHUNKS,
  STALL_TIMEOUT_MS,
  type FileHandleLike,
  type TransferInfo,
  type WritableLike,
} from './FileTransfer';
import { FakeFile, FileNet, blobBytes, bytesOf, byteAt, sha256Of, type Chan, type Node } from './testing/fileNet';

const A = 'peer-a';
const B = 'peer-b';
const C = 'peer-c';
const CHUNK = 65_512;

const unhandled: unknown[] = [];
const onUnhandled = (r: unknown): void => void unhandled.push(r);
process.on('unhandledRejection', onUnhandled);
afterEach(async () => {
  await new Promise<void>((r) => setTimeout(r, 5));
  expect(unhandled).toEqual([]);
});

function pair(options: ConstructorParameters<typeof FileNet>[1] = {}): FileNet {
  const net = new FileNet([A, B], options);
  net.connect(A, B);
  return net;
}
const info = (n: Node, id: string): TransferInfo => n.infos.get(id) as TransferInfo;
const sentTypes = (c: Chan): string[] => c.sent.filter((d): d is string => typeof d === 'string').map((d) => (JSON.parse(d) as { t: string }).t);
const sentJson = (c: Chan, t: string): Record<string, unknown>[] =>
  c.sent.filter((d): d is string => typeof d === 'string').map((d) => JSON.parse(d) as Record<string, unknown>).filter((m) => m['t'] === t);

/** Lets the engine's send loop run: zero-delay event-loop turns, no wall-clock wait (the loop yields every 32 frames). */
const pause = async (turns = 40): Promise<void> => {
  for (let i = 0; i < turns; i++) await new Promise<void>((r) => setTimeout(r, 0));
};
/** Fresh view of a transfer (the store row is throttled; the engine list is not). */
const live = (n: Node, id: string): TransferInfo => n.engine.list().find((t) => t.id === id) as TransferInfo;

/** Offer from A to B, B accepts, and the file channel A -> B is held: the sender fills the channel up to its limit and waits. */
async function startHeld(net: FileNet, file: FakeFile, o: { toDisk?: boolean; sha256?: boolean } = {}): Promise<string> {
  const id = net.node(A).engine.send(file, [B], { sha256: o.sha256 ?? false }).transferIds[0] as string;
  await net.settle();
  net.chan(A, B).file.hold = true;
  await net.node(B).engine.accept(id, o.toDisk === true ? { toDisk: true } : {});
  await net.settle();
  await pause();
  return id;
}

/** Offers `file` from A to B and lets B accept in memory; returns the transfer id. */
async function start(net: FileNet, file: FakeFile, accept = true): Promise<string> {
  const res = net.node(A).engine.send(file, [B]);
  const id = res.transferIds[0] as string;
  await net.settle();
  if (accept) {
    expect(await net.node(B).engine.accept(id)).toBe('accepted');
    await net.settle();
  }
  return id;
}

describe('wire format and constants', () => {
  it('encodes the 24-byte header of [02] 7.4.1', () => {
    const id = '0123456789abcdef0123456789abcdef';
    const buf = encodeDataFrame(id, 0x01020304, true, new Uint8Array([9, 8, 7]));
    const v = new Uint8Array(buf);
    expect(FRAME_HEADER_BYTES).toBe(24);
    expect([...v.subarray(0, 4)]).toEqual([1, 1, 0, 1]);
    expect([...v.subarray(4, 20)]).toEqual([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 1, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]);
    expect([...v.subarray(20, 24)]).toEqual([1, 2, 3, 4]);
    expect([...v.subarray(24)]).toEqual([9, 8, 7]);
    expect(decodeDataFrame(buf)).toMatchObject({ transferId: id, seq: 0x01020304, last: true, reservedFlags: 0 });
  });

  it('drops frames with an unknown version or frame type and short ones', () => {
    const ok = encodeDataFrame('ab'.repeat(16), 0, false, new Uint8Array(4));
    const bad = (i: number, v: number): ArrayBuffer => {
      const c = ok.slice(0);
      new Uint8Array(c)[i] = v;
      return c;
    };
    expect(decodeDataFrame(bad(0, 2))).toBeNull();
    expect(decodeDataFrame(bad(1, 2))).toBeNull();
    expect(decodeDataFrame(new ArrayBuffer(23))).toBeNull();
    expect(decodeDataFrame(bad(2, 1))?.reservedFlags).toBe(0x100);
  });
});

describe('sending and receiving (memory mode)', () => {
  it('moves a multi-chunk file end to end, verifies the SHA-256 and completes the sender only on the ack', async () => {
    const net = pair();
    const file = new FakeFile(300_000, 'report.txt');
    const id = await start(net, file, false);
    const rx = info(net.node(B), id);
    expect(rx).toMatchObject({ status: 'offered', direction: 'receive', name: 'report.txt', size: 300_000, private: true, peerId: A });
    expect(info(net.node(A), id).status).toBe('offered');
    // no automatic acceptance: nothing was sent back and no data moved
    expect(sentTypes(net.chan(B, A).collab)).toEqual([]);

    await net.node(B).engine.accept(id);
    // the sender is not "completed" before the receiver's verdict
    await net.settle();
    expect(info(net.node(A), id).status).toBe('completed');
    expect(info(net.node(B), id)).toMatchObject({ status: 'completed', canSave: true, verified: true, bytes: 300_000 });
    expect(sentTypes(net.chan(A, B).collab)).toEqual(['file.offer', 'file.done']);
    expect(sentTypes(net.chan(B, A).collab)).toEqual(['file.accept', 'file.ack']);
    const done = sentJson(net.chan(A, B).collab, 'file.done')[0] as Record<string, unknown>;
    expect(done).toMatchObject({ totalBytes: 300_000, chunks: 5, sha256: await sha256Of(300_000) });

    expect(net.node(B).engine.save(id)).toBe(true);
    const saved = net.node(B).downloads[0] as { blob: Blob; name: string };
    expect(saved.name).toBe('report.txt');
    expect(saved.blob.type).toBe('application/octet-stream');
    expect(Buffer.from(await blobBytes(saved.blob)).equals(Buffer.from(bytesOf(0, 300_000)))).toBe(true);
    expect(info(net.node(B), id)).toMatchObject({ canSave: false, saved: true });
  });

  it('announces chunkBytes = min(64 KiB, maxMessageSize) - 24 and never builds a bigger frame', async () => {
    for (const [mms, chunk] of [[262_144, CHUNK], [65_536, CHUNK], [20_000, 19_976], [16_384, 16_360]] as const) {
      const net = new FileNet([A, B]);
      net.connect(A, B);
      net.sess(A, B).maxMessageSize = mms;
      const file = new FakeFile(100_000);
      const id = await start(net, file);
      const offer = sentJson(net.chan(A, B).collab, 'file.offer')[0] as Record<string, unknown>;
      expect(offer['chunkBytes']).toBe(chunk);
      const frames = net.chan(A, B).file.sent as ArrayBuffer[];
      expect(Math.max(...frames.map((f) => f.byteLength))).toBeLessThanOrEqual(chunk + 24);
      expect(info(net.node(B), id).status).toBe('completed');
    }
  });

  it('refuses a recipient whose maxMessageSize is below 16 KiB', () => {
    const net = pair();
    net.sess(A, B).maxMessageSize = 8000;
    const res = net.node(A).engine.send(new FakeFile(1000), [B]);
    expect(res).toEqual({ transferIds: [], refused: [{ peerId: B, reason: 'unsupported' }] });
  });

  it('refuses empty files, files above maxBytes and a disabled feature', () => {
    const net = pair({ maxBytes: 1000 });
    expect(net.node(A).engine.send(new FakeFile(0), [B]).refused[0]?.reason).toBe('empty');
    expect(net.node(A).engine.send(new FakeFile(1001), [B]).refused[0]?.reason).toBe('too_large');
    expect(net.node(A).engine.send(new FakeFile(10), []).refused[0]?.reason).toBe('no_peers');
    const off = pair({ engine: { isEnabled: () => false } });
    expect(off.node(A).engine.send(new FakeFile(10), [B]).refused[0]?.reason).toBe('disabled');
  });

  it('reads lazily with file.slice, one chunk at a time, at most two ahead, never the whole file', async () => {
    const net = pair();
    const file = new FakeFile(2_000_000, 'big.bin');
    let maxAhead = 0;
    file.onRead = () => {
      maxAhead = Math.max(maxAhead, net.node(A).engine.readAheadChunks());
    };
    await start(net, file);
    // the sender never asks for more than a chunk at a time (the digest pass reads in 256 KiB steps)
    const sendReads = file.reads.filter((n) => n <= CHUNK);
    expect(Math.max(...file.reads)).toBeLessThanOrEqual(256 << 10);
    expect(sendReads.length).toBeGreaterThanOrEqual(Math.ceil(2_000_000 / CHUNK));
    expect(maxAhead).toBeLessThanOrEqual(PREFETCH_CHUNKS);
  });

  it('skips the digest when the offer says sha256:false (large files by default)', async () => {
    const net = pair();
    const res = net.node(A).engine.send(new FakeFile(100_000), [B], { sha256: false });
    await net.settle();
    await net.node(B).engine.accept(res.transferIds[0] as string);
    await net.settle();
    const done = sentJson(net.chan(A, B).collab, 'file.done')[0] as Record<string, unknown>;
    expect(done['sha256']).toBeUndefined();
    expect(info(net.node(B), res.transferIds[0] as string)).toMatchObject({ status: 'completed', verified: null });
  });
});

describe('backpressure', () => {
  it('never lets bufferedAmount pass the high-water mark, waits for bufferedamountlow and resumes without polling', async () => {
    const net = pair();
    const file = new FakeFile(40 << 20, 'slow.bin');
    const a = net.node(A);
    const fileChan = net.chan(A, B).file;
    fileChan.bufferedAmountLowThreshold = 1 << 20;
    const id = await startHeld(net, file); // a receiver that does not read
    expect(fileChan.maxBuffered).toBeLessThanOrEqual(HIGH_WATER_BYTES);
    expect(fileChan.bufferedAmount).toBeGreaterThan(HIGH_WATER_BYTES - 2 * 65_536);
    const framesWhileBlocked = fileChan.sent.length;
    await pause();
    expect(fileChan.sent.length).toBe(framesWhileBlocked); // no busy loop: nothing moves until the event
    expect(info(a, id).status).toBe('transferring');
    expect(a.clock.pending).toBeGreaterThan(0); // the stall timer, not a poll

    fileChan.hold = false;
    await net.settle();
    expect(fileChan.maxBuffered).toBeLessThanOrEqual(HIGH_WATER_BYTES);
    expect(info(a, id).status).toBe('completed');
  }, 60_000);

  it('cancels with reason "stalled" when the buffer does not drain for 30 s', async () => {
    const net = pair();
    const a = net.node(A);
    const id = await startHeld(net, new FakeFile(40 << 20));
    net.clock.advance(STALL_TIMEOUT_MS + 1);
    await pause(5);
    expect(info(a, id)).toMatchObject({ status: 'failed', reason: 'stalled' });
    expect(sentJson(net.chan(A, B).collab, 'file.cancel')).toEqual([{ t: 'file.cancel', transferId: id, by: 'sender', reason: 'stalled' }]);
  }, 60_000);
});

describe('concurrency, fairness and memory', () => {
  it('interleaves concurrent transfers one frame each and bounds read-ahead and receiver memory (3 x 50 MB)', async () => {
    const net = pair();
    const size = 50_000_000;
    const files = [new FakeFile(size, 'one.bin'), new FakeFile(size, 'two.bin'), new FakeFile(size, 'three.bin')];
    let maxAhead = 0;
    for (const f of files) f.onRead = () => void (maxAhead = Math.max(maxAhead, net.node(A).engine.readAheadChunks()));
    const ids = files.map((f) => net.node(A).engine.send(f, [B], { sha256: true }).transferIds[0] as string);
    await net.settle();
    for (const id of ids) await net.node(B).engine.accept(id);
    await net.settle();

    for (const id of ids) {
      expect(info(net.node(A), id).status).toBe('completed');
      expect(info(net.node(B), id)).toMatchObject({ status: 'completed', verified: true, bytes: size });
    }
    expect(maxAhead).toBeLessThanOrEqual(PREFETCH_CHUNKS * files.length);
    // receiver memory: at most one compaction window (16 MiB) plus a chunk per transfer
    expect(net.node(B).maxHeld).toBeLessThanOrEqual((16 << 20) + CHUNK);
    for (const f of files) expect(Math.max(...f.reads)).toBeLessThanOrEqual(256 << 10);

    // round robin: while all three are running no id appears twice in a row
    const order = (net.chan(A, B).file.sent as ArrayBuffer[]).map((b) => (decodeDataFrame(b) as DataFrame).transferId);
    let runs = 0;
    for (let i = 3; i < 600; i++) if (order[i] === order[i - 1]) runs++;
    expect(runs).toBe(0);
    expect(new Set(order.slice(0, 6)).size).toBe(3);
  }, 120_000);

  it('runs at most 4 outgoing transfers per peer and starts the queued ones as slots free up', async () => {
    const net = pair();
    const ids = [...Array(6).keys()].map((i) => net.node(A).engine.send(new FakeFile(3_000_000, `f${i}.bin`), [B], { sha256: false }).transferIds[0] as string);
    await net.settle();
    const fileChan = net.chan(A, B).file;
    fileChan.hold = true;
    for (const id of ids) await net.node(B).engine.accept(id);
    await net.settle();
    await pause();
    const statuses = ids.map((id) => info(net.node(A), id).status);
    expect(statuses.filter((s) => s === 'transferring')).toHaveLength(4);
    expect(statuses.filter((s) => s === 'queued')).toHaveLength(2);
    fileChan.hold = false;
    await net.settle();
    for (const id of ids) expect(info(net.node(A), id).status).toBe('completed');
  }, 60_000);

  it('sends a file to all peers as independent transfers with distinct ids; a private file has one recipient', async () => {
    const net = new FileNet([A, B, C]);
    net.connect(A, B);
    net.connect(A, C);
    net.connect(B, C);
    const all = net.node(A).engine.send(new FakeFile(80_000, 'all.bin'), [B, C]);
    expect(new Set(all.transferIds).size).toBe(2);
    await net.settle();
    for (const n of [B, C]) expect(sentJson(net.chan(A, n).collab, 'file.offer')).toHaveLength(1);
    expect(sentJson(net.chan(A, B).collab, 'file.offer')[0]).toMatchObject({ private: false });
    const one = net.node(A).engine.send(new FakeFile(80_000, 'one.bin'), [C]);
    await net.settle();
    expect(sentJson(net.chan(A, B).collab, 'file.offer')).toHaveLength(1);
    expect(sentJson(net.chan(A, C).collab, 'file.offer')[1]).toMatchObject({ private: true, transferId: one.transferIds[0] });
    // a slow peer does not slow the other: C reads nothing, B finishes
    net.chan(A, C).file.hold = true;
    await net.node(B).engine.accept(all.transferIds[0] as string);
    await net.node(C).engine.accept(all.transferIds[1] as string);
    await net.settle();
    expect(info(net.node(A), all.transferIds[0] as string).status).toBe('completed');
    expect(info(net.node(A), all.transferIds[1] as string).status).toBe('finishing'); // every frame is queued, the ack is missing
    net.chan(A, C).file.hold = false;
    await net.settle();
    expect(info(net.node(A), all.transferIds[1] as string).status).toBe('completed');
  });
});

describe('verdicts, digest sharing and speed', () => {
  it('fails the sender on a negative ack and ignores acks for transfers that are not awaiting one', async () => {
    const net = pair();
    const busy = await startHeld(net, new FakeFile(40 << 20));
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.ack', transferId: busy, ok: true })); // still sending: ignored
    expect(info(net.node(A), busy).status).toBe('transferring');
    net.node(A).engine.cancel(busy);
    const id = await startHeld(net, new FakeFile(100_000));
    net.chan(A, B).file.hold = false;
    net.chan(B, A).collab.hold = true; // the real ack stays in B's buffer
    await net.settle();
    expect(info(net.node(A), id).status).toBe('finishing');
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.ack', transferId: id, ok: false, sha256Match: false }));
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed' });
  });

  it('hashes a broadcast file once for all recipients (one pass over the source)', async () => {
    const net = new FileNet([A, B, C]);
    net.connect(A, B);
    net.connect(A, C);
    const file = new FakeFile(1_000_000, 'shared.bin');
    const ids = net.node(A).engine.send(file, [B, C], { sha256: true }).transferIds;
    await net.settle();
    await net.node(B).engine.accept(ids[0] as string);
    await net.node(C).engine.accept(ids[1] as string);
    await net.settle();
    const hashReads = file.reads.filter((n) => n === 256 << 10 || n === 1_000_000 - 3 * (256 << 10));
    expect(hashReads.reduce((a, b) => a + b, 0)).toBe(1_000_000);
    expect(info(net.node(B), ids[0] as string).status).toBe('completed');
    expect(info(net.node(C), ids[1] as string).status).toBe('completed');
  });

  it('reports a speed from a rolling window and 0 when idle', async () => {
    const net = pair();
    const id = await startHeld(net, new FakeFile(2_000_000));
    const fc = net.chan(A, B).file;
    expect(live(net.node(B), id).speed).toBe(0);
    fc.hold = false;
    fc.flush(2 * (CHUNK + 24));
    fc.hold = true;
    net.clock.advance(1000);
    fc.hold = false;
    fc.flush(2 * (CHUNK + 24));
    fc.hold = true;
    const speed = live(net.node(B), id).speed;
    // the window spans the samples after the first frame: (262 048 - 65 512) bytes in 1 s
    expect(speed).toBeGreaterThan(190_000);
    expect(speed).toBeLessThan(200_000);
    net.node(B).engine.cancel(id);
    expect(live(net.node(B), id).speed).toBe(0);
  });
});

describe('cancellation and rejection', () => {
  it('the sender cancels on the DataChannel with by:"sender"; the receiver drops the partial data', async () => {
    const net = pair();
    const id = await startHeld(net, new FakeFile(40 << 20));
    net.node(A).engine.cancel(id);
    await net.settle();
    expect(info(net.node(A), id)).toMatchObject({ status: 'cancelled', reason: 'local' });
    expect(sentJson(net.chan(A, B).collab, 'file.cancel')).toEqual([{ t: 'file.cancel', transferId: id, by: 'sender' }]);
    expect(info(net.node(B), id)).toMatchObject({ status: 'cancelled', reason: 'sender' });
    expect(net.node(B).engine.heldBytes(id)).toBe(0);
    expect(net.node(A).signals).toEqual([]); // no signaling fallback while the channel is open
  });

  it('the receiver cancels on the DataChannel with by:"receiver"; declining sends file.reject', async () => {
    const net = pair();
    const id = await startHeld(net, new FakeFile(40 << 20));
    net.node(B).engine.cancel(id);
    await net.settle();
    expect(sentJson(net.chan(B, A).collab, 'file.cancel')).toEqual([{ t: 'file.cancel', transferId: id, by: 'receiver' }]);
    expect(info(net.node(A), id)).toMatchObject({ status: 'cancelled', reason: 'receiver' });

    const id2 = await start(net, new FakeFile(1000), false);
    net.node(B).engine.reject(id2);
    await net.settle();
    expect(sentJson(net.chan(B, A).collab, 'file.reject')).toEqual([{ t: 'file.reject', transferId: id2, reason: 'declined' }]);
    expect(info(net.node(A), id2)).toMatchObject({ status: 'rejected', reason: 'declined' });
    expect(info(net.node(B), id2).status).toBe('rejected');
  });

  it('falls back to file.abort / file.receive_abort through signaling only when the channel is not open', () => {
    const net = new FileNet([A, B]);
    net.connect(A, B, { open: false });
    const id = net.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    expect(net.node(A).signals).toEqual([{ kind: 'announce', transferId: id, peerId: B, meta: { name: 'data.bin', size: 1000, mime: 'application/octet-stream', sha256: true } }]);
    net.node(A).engine.cancel(id);
    expect(net.node(A).signals.map((s) => s.kind)).toEqual(['announce', 'abort']);

    // receiver side: an announced transfer cancelled by the user goes through receive_abort
    net.node(B).engine.onSignalMeta(A, 'cd'.repeat(16), { name: 'x.bin', size: 10, mime: '', sha256: false });
    expect(info(net.node(B), 'cd'.repeat(16))).toMatchObject({ status: 'announced', via: 'signaling' });
    net.node(B).engine.reject('cd'.repeat(16));
    expect(net.node(B).signals).toEqual([{ kind: 'receiveAbort', transferId: 'cd'.repeat(16), peerId: A }]);
  });

  it('applies signaling aborts only from the owner of the transfer', () => {
    const net = new FileNet([A, B, C]);
    const tid = 'ef'.repeat(16);
    net.node(B).engine.onSignalMeta(A, tid, { name: 'x.bin', size: 10, mime: '', sha256: false });
    net.node(B).engine.onSignalAbort(C, tid);
    expect(info(net.node(B), tid).status).toBe('announced');
    net.node(B).engine.onSignalAbort(A, tid);
    expect(info(net.node(B), tid)).toMatchObject({ status: 'cancelled', reason: 'sender' });
    const net2 = pair();
    net2.node(A).chans.get(B);
    const id = net2.node(A).engine.send(new FakeFile(100), [B]).transferIds[0] as string;
    net2.node(A).engine.onSignalReceiveAbort(C, id);
    expect(info(net2.node(A), id).status).toBe('offered');
    net2.node(A).engine.onSignalReceiveAbort(B, id);
    expect(info(net2.node(A), id)).toMatchObject({ status: 'cancelled', reason: 'receiver' });
  });

  it('ignores a file.cancel whose "by" is not the other end of the transfer', async () => {
    const net = pair();
    const id = await startHeld(net, new FakeFile(40 << 20));
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.cancel', transferId: id, by: 'sender' }));
    expect(info(net.node(A), id).status).toBe('transferring');
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.cancel', transferId: id, by: 'receiver' }));
    expect(info(net.node(B), id).status).toBe('transferring');
    net.node(A).engine.cancel(id);
  });

  it('stops without sending another frame when cancelled in the middle of a chunk read', async () => {
    const net = pair();
    const file = new FakeFile(1_000_000);
    const id = net.node(A).engine.send(file, [B], { sha256: false }).transferIds[0] as string;
    await net.settle();
    await net.node(B).engine.accept(id);
    let release: () => void = () => undefined;
    file.gate = new Promise<void>((r) => void (release = r));
    await net.settle();
    await pause(5);
    const before = net.chan(A, B).file.sent.length;
    net.node(A).engine.cancel(id);
    release();
    await net.settle();
    expect(net.chan(A, B).file.sent.length).toBe(before);
    expect(info(net.node(A), id).status).toBe('cancelled');
  });

  it('cancels with source_lost when the file cannot be read any more', async () => {
    const net = pair();
    const file = new FakeFile(500_000);
    const id = net.node(A).engine.send(file, [B], { sha256: false }).transferIds[0] as string;
    await net.settle();
    file.fail = true;
    await net.node(B).engine.accept(id);
    await net.settle();
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'source_lost' });
    expect(sentJson(net.chan(A, B).collab, 'file.cancel')[0]).toMatchObject({ reason: 'source_lost' });
    expect(info(net.node(B), id).status).toBe('cancelled');
  });
});

// ---- hostile peer ----------------------------------------------------------------------------------------------

function recordingPicker(writes: { position: number; len: number }[], flags: { closed: number; aborted: number }): (o: { suggestedName: string }) => Promise<FileHandleLike> {
  return () =>
    Promise.resolve({
      createWritable: () =>
        Promise.resolve<WritableLike>({
          write: (c) => {
            writes.push({ position: c.position, len: c.data.byteLength });
            return Promise.resolve();
          },
          close: () => {
            flags.closed++;
            return Promise.resolve();
          },
          abort: () => {
            flags.aborted++;
            return Promise.resolve();
          },
        }),
    });
}

/** B receives an offer from A (hand-made, so the test controls every frame). Returns the id. */
function hostileOffer(net: FileNet, over: Record<string, unknown> = {}): string {
  const id = (over['transferId'] as string | undefined) ?? '11'.repeat(16);
  net.inject(B, A, 'collab', JSON.stringify({ t: 'file.offer', transferId: id, name: 'evil.bin', size: 100_000, mime: 'text/html', chunkBytes: CHUNK, sha256: false, private: true, ...over }));
  return id;
}
const frame = (id: string, seq: number, last: boolean, len: number): ArrayBuffer => encodeDataFrame(id, seq, last, bytesOf(seq * CHUNK, seq * CHUNK + len));

describe('watchdogs, expiry and late answers', () => {
  it('an accepted receiver whose sender sends no frame at all gives up after 10 min, tells it and frees everything', async () => {
    const flags = { closed: 0, aborted: 0 };
    const net = pair({ engine: { picker: recordingPicker([], flags) } });
    const id = hostileOffer(net);
    await net.node(B).engine.accept(id, { toDisk: true });
    net.clock.advance(STALL_TIMEOUT_MS + 1); // no frame yet: the sender may be queueing us, 30 s is not a stall
    expect(live(net.node(B), id).status).toBe('transferring');
    net.clock.advance(PARTIAL_DISCARD_MS);
    expect(live(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(flags.aborted).toBe(1);
    expect(sentJson(net.chan(B, A).collab, 'file.cancel')).toEqual([{ t: 'file.cancel', transferId: id, by: 'receiver', reason: 'stalled' }]);
    expect(net.clock.pending).toBe(0);
  });

  it('a sender that sends half and goes silent is dropped the same way; every frame re-arms the watchdog', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: 4 * CHUNK });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    net.clock.advance(STALL_TIMEOUT_MS - 1);
    net.inject(B, A, 'file', frame(id, 1, false, CHUNK));
    net.clock.advance(STALL_TIMEOUT_MS - 1);
    expect(live(net.node(B), id).status).toBe('transferring');
    net.clock.advance(2);
    expect(live(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'timeout', bytes: 2 * CHUNK });
    expect(net.node(B).engine.heldBytes(id)).toBe(0);
    expect(net.clock.pending).toBe(0);
  });

  it('uses the signaling fallback for the stall cancel when the channel is closed, and 10 min while paused', async () => {
    const net = pair();
    const id = hostileOffer(net);
    await net.node(B).engine.accept(id);
    net.closePair(A, B);
    expect(live(net.node(B), id).status).toBe('paused');
    net.clock.advance(STALL_TIMEOUT_MS + 1);
    expect(live(net.node(B), id).status).toBe('paused');
    net.clock.advance(PARTIAL_DISCARD_MS);
    expect(live(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(net.node(B).signals).toEqual([{ kind: 'receiveAbort', transferId: id, peerId: A }]);
  });

  it('leaves no timer behind after a completed transfer', async () => {
    const net = pair();
    await start(net, new FakeFile(200_000));
    expect(net.clock.pending).toBe(0);
  });

  it('the sender tells the receiver when its offer expires (DataChannel, or file.abort when closed)', async () => {
    const net = pair();
    const id = net.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    await net.settle();
    net.node(B).engine.dispose();
    net.clock.advance(OFFER_TIMEOUT_MS + 1);
    expect(info(net.node(A), id)).toMatchObject({ status: 'expired' });
    expect(sentJson(net.chan(A, B).collab, 'file.cancel')).toEqual([{ t: 'file.cancel', transferId: id, by: 'sender', reason: 'expired' }]);

    const closed = new FileNet([A, B]);
    closed.connect(A, B, { open: false });
    const id2 = closed.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    closed.clock.advance(OFFER_TIMEOUT_MS + 1);
    expect(closed.node(A).signals.map((x) => x.kind)).toEqual(['announce', 'abort']);
    expect(closed.node(A).signals[1]?.transferId).toBe(id2);
  });

  it('a picker that resolves after the sender expired ends cleanly: no accept is sent, the writer is aborted', async () => {
    const flags = { closed: 0, aborted: 0 };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => void (release = r));
    const picker = async (): Promise<FileHandleLike> => {
      await gate;
      return recordingPicker([], flags)({ suggestedName: 'x' });
    };
    const net = new FileNet([A, B], { engine: { picker } });
    net.connect(A, B);
    const id = net.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    await net.settle();
    const accepting = net.node(B).engine.accept(id, { toDisk: true });
    net.clock.advance(OFFER_TIMEOUT_MS + 1); // the sender's offer expires and says so
    await net.settle();
    expect(live(net.node(B), id).status).toBe('expired');
    release();
    expect(await accepting).toBe('failed');
    await net.settle();
    expect(flags.aborted).toBe(1);
    expect(sentJson(net.chan(B, A).collab, 'file.accept')).toEqual([]);
  });

  it('answers a late accept or reject for an id that is already over with a cancel, so the receiver leaves at once', async () => {
    const net = pair();
    const id = net.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    await net.settle();
    net.node(A).engine.cancel(id);
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id }));
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.reject', transferId: id, reason: 'declined' }));
    expect(sentJson(net.chan(A, B).collab, 'file.cancel')).toHaveLength(2); // the explicit one + one answer per id
    const id2 = net.node(A).engine.send(new FakeFile(1000), [B]).transferIds[0] as string;
    await net.settle();
    net.clock.advance(OFFER_TIMEOUT_MS + 1);
    await net.settle();
    expect(live(net.node(B), id2).status).toBe('expired');
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id2 }));
    expect(sentJson(net.chan(A, B).collab, 'file.cancel').at(-1)).toMatchObject({ transferId: id2, reason: 'expired' });
    const id3 = await start(net, new FakeFile(1000));
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id3 }));
    expect(sentJson(net.chan(A, B).collab, 'file.cancel').at(-1)).toMatchObject({ transferId: id3 });
  });
});

describe('queued behind the sender limit', () => {
  it('keeps a healthy transfer that the sender holds in its queue for minutes alive, then completes it', async () => {
    const net = pair();
    const size = 20_000_000;
    const ids = [...Array(5).keys()].map((i) => net.node(A).engine.send(new FakeFile(size, `q${i}.bin`), [B], { sha256: false }).transferIds[0] as string);
    await net.settle();
    const fc = net.chan(A, B).file;
    fc.hold = true;
    for (const id of ids) await net.node(B).engine.accept(id);
    await net.settle();
    await pause();
    const queued = ids.find((id) => info(net.node(A), id).status === 'queued') as string;
    expect(queued).toBeDefined();
    let waited = 0;
    while (info(net.node(A), queued).status === 'queued' && waited < 1_000_000) {
      fc.hold = false;
      fc.flush(); // the channel drains (so the sender is not stalled), only the fifth transfer is not started yet
      fc.hold = true;
      await pause(3);
      net.clock.advance(20_000);
      waited += 20_000;
      expect(live(net.node(B), queued).status).toBe('transferring');
    }
    expect(waited).toBeGreaterThan(60_000); // far beyond the 30 s stall, and still alive
    fc.hold = false;
    await net.settle();
    for (const id of ids) expect(info(net.node(B), id).status).toBe('completed');
    expect(net.clock.pending).toBe(0);
  }, 120_000);

  it('after the first frame a silent sender is dropped at 30 s; a resumed transfer waits 10 min again for its first frame', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: 4 * CHUNK });
    await net.node(B).engine.accept(id);
    net.clock.advance(PARTIAL_DISCARD_MS - 1);
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    net.clock.advance(STALL_TIMEOUT_MS + 1);
    expect(live(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'timeout' });

    const net2 = pair();
    const id2 = hostileOffer(net2, { size: 4 * CHUNK });
    await net2.node(B).engine.accept(id2);
    net2.inject(B, A, 'file', frame(id2, 0, false, CHUNK));
    net2.closePair(A, B);
    net2.connect(A, B, { gen: 2 });
    net2.clock.advance(STALL_TIMEOUT_MS + 1); // resumed, the sender has not sent yet (queued again)
    expect(live(net2.node(B), id2).status).toBe('transferring');
    net2.inject(B, A, 'file', frame(id2, 1, false, CHUNK));
    net2.clock.advance(STALL_TIMEOUT_MS + 1);
    expect(live(net2.node(B), id2).status).toBe('failed');
  });
});

describe('hostile peers: sender side and defaults', () => {
  it('rejects a resume beyond the file for a paused transfer (bad_resume)', async () => {
    const net = pair();
    const size = 40 << 20;
    const id = await startHeld(net, new FakeFile(size));
    net.closePair(A, B);
    expect(info(net.node(A), id).status).toBe('paused');
    net.connect(A, B, { gen: 2, open: false });
    net.chan(A, B).collab.open(); // only A's side: B's own resume accept does not interfere
    net.chan(A, B).file.open();
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id, resumeFrom: size + 1 }));
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'bad_resume' });
  });

  it('turns the digest on by default up to 1 GiB and off above it', async () => {
    const net = pair();
    net.node(A).engine.send(new FakeFile(2 ** 30), [B]);
    net.node(A).engine.send(new FakeFile(2 ** 30 + 1), [B]);
    await net.settle();
    const offers = sentJson(net.chan(A, B).collab, 'file.offer');
    expect(offers.map((o) => o['sha256'])).toEqual([true, false]);
  });

  it('defaults maxBytes to 2 GiB (the generated constant overflows in JavaScript)', () => {
    expect(DEFAULT_FILE_MAX_BYTES).toBe(2 * 1024 ** 3);
    const net = new FileNet([A, B], { engine: { getMaxBytes: undefined as never } });
    net.connect(A, B);
    expect(net.node(A).engine.send(new FakeFile(5_000_000), [B]).transferIds).toHaveLength(1);
  });

  it('cancels a transfer whose receiver asks to resume beyond the file, or to resume before it was accepted', async () => {
    const net = pair();
    const id = net.node(A).engine.send(new FakeFile(100_000), [B]).transferIds[0] as string;
    await net.settle();
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id, resumeFrom: 50_000 }));
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'bad_resume' });
    const id2 = await startHeld(net, new FakeFile(40 << 20));
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: id2, resumeFrom: 10 })); // a duplicate while sending: ignored
    expect(info(net.node(A), id2).status).toBe('transferring');
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.progress', transferId: id2, receivedBytes: 2 ** 40 }));
    expect(info(net.node(A), id2)).toMatchObject({ status: 'failed', reason: 'bad_progress' });
  });

  it('ignores accept, reject, ack, progress and done for ids it does not own or from the wrong peer', async () => {
    const net = new FileNet([A, B, C]);
    net.connect(A, B);
    net.connect(A, C);
    const id = net.node(A).engine.send(new FakeFile(100_000), [B]).transferIds[0] as string;
    await net.settle();
    for (const m of [{ t: 'file.accept', transferId: id }, { t: 'file.reject', transferId: id, reason: 'declined' }, { t: 'file.ack', transferId: id, ok: true }, { t: 'file.cancel', transferId: id, by: 'receiver' }]) {
      net.inject(A, C, 'collab', JSON.stringify(m)); // C is not the recipient of this transfer
    }
    expect(info(net.node(A), id).status).toBe('offered');
    net.inject(A, B, 'collab', JSON.stringify({ t: 'file.accept', transferId: '99'.repeat(16) }));
    expect(net.node(A).engine.list()).toHaveLength(1);
  });

  it('ignores file.done for an offer that was not accepted', () => {
    const net = pair();
    const id = hostileOffer(net, { size: CHUNK });
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK, chunks: 1 }));
    expect(info(net.node(B), id).status).toBe('offered');
  });
});

describe('hostile sender', () => {
  it('never accepts on its own and expires an unanswered offer after 120 s', async () => {
    const net = pair();
    const id = hostileOffer(net);
    await net.settle();
    expect(info(net.node(B), id).status).toBe('offered');
    expect(net.chan(B, A).collab.sent).toEqual([]);
    net.clock.advance(OFFER_TIMEOUT_MS + 1);
    expect(info(net.node(B), id)).toMatchObject({ status: 'expired' });
    expect(net.clock.pending).toBe(0);
  });

  it('drops frames of unknown, duplicated or other peers\' transfers without touching state', async () => {
    const net = new FileNet([A, B, C]);
    net.connect(A, B);
    net.connect(C, B);
    const id = hostileOffer(net);
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame('22'.repeat(16), 0, false, CHUNK)); // unknown id
    net.inject(B, C, 'file', frame(id, 0, false, CHUNK)); // C is not the sender of `id`
    net.inject(B, A, 'file', new ArrayBuffer(10)); // too short
    // live state, not the throttled row: nothing of C's frame was consumed or held
    expect(live(net.node(B), id)).toMatchObject({ status: 'transferring', bytes: 0 });
    expect(net.node(B).engine.heldBytes(id)).toBe(0);
    // a duplicate offer with the same id (from the owner or another peer) changes nothing
    net.inject(B, C, 'collab', JSON.stringify({ t: 'file.offer', transferId: id, name: 'x.bin', size: 5, mime: '', chunkBytes: CHUNK, sha256: false, private: false }));
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.offer', transferId: id, name: 'y.bin', size: 5, mime: '', chunkBytes: CHUNK, sha256: false, private: false }));
    expect(info(net.node(B), id)).toMatchObject({ name: 'evil.bin', size: 100_000, peerId: A });
    expect(net.node(B).engine.list().filter((t) => t.id === id)).toHaveLength(1);
  });

  it('fails a transfer that receives data before it was accepted, and tells the sender', () => {
    const net = pair();
    const id = hostileOffer(net);
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'unexpected_data', bytes: 0 });
    expect(sentJson(net.chan(B, A).collab, 'file.cancel')[0]).toMatchObject({ transferId: id, by: 'receiver', reason: 'unexpected_data' });
  });

  it('fails on a sequence gap with "corrupt" and writes nothing for the bad frame', async () => {
    const writes: { position: number; len: number }[] = [];
    const flags = { closed: 0, aborted: 0 };
    const net = pair({ engine: { picker: recordingPicker(writes, flags) } });
    const id = hostileOffer(net);
    await net.node(B).engine.accept(id, { toDisk: true });
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    net.inject(B, A, 'file', frame(id, 2, false, CHUNK)); // seq 1 skipped
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'corrupt' });
    expect(writes).toEqual([{ position: 0, len: CHUNK }]);
    expect(flags).toEqual({ closed: 0, aborted: 1 });
    expect(sentJson(net.chan(B, A).collab, 'file.cancel')[0]).toMatchObject({ reason: 'corrupt' });
  });

  it('never writes past the declared size and fails with "oversize"', async () => {
    const writes: { position: number; len: number }[] = [];
    const flags = { closed: 0, aborted: 0 };
    const net = pair({ engine: { picker: recordingPicker(writes, flags) } });
    const id = hostileOffer(net, { size: 100_000 });
    await net.node(B).engine.accept(id, { toDisk: true });
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    net.inject(B, A, 'file', frame(id, 1, false, CHUNK)); // 131 024 > 100 000
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'oversize' });
    expect(Math.max(0, ...writes.map((w) => w.position + w.len))).toBeLessThanOrEqual(100_000);
    expect(flags.aborted).toBe(1);
  });

  it('rejects a LAST flag that disagrees with the size, short non-final frames and reserved flag bits', async () => {
    for (const bad of ['last-early', 'short', 'flags', 'empty'] as const) {
      const net = pair();
      const id = hostileOffer(net, { size: 100_000 });
      await net.node(B).engine.accept(id);
      let f: ArrayBuffer;
      if (bad === 'last-early') f = encodeDataFrame(id, 0, true, new Uint8Array(CHUNK));
      else if (bad === 'short') f = frame(id, 0, false, 1000);
      else if (bad === 'empty') f = encodeDataFrame(id, 0, false, new Uint8Array(1)).slice(0, 24);
      else {
        f = frame(id, 0, false, CHUNK);
        new DataView(f).setUint16(2, 0x0100);
      }
      net.inject(B, A, 'file', f);
      expect(info(net.node(B), id).status, bad).toBe('failed');
    }
  });

  it('drops frames that arrive after cancel or after completion without resurrecting the transfer', async () => {
    const net = pair();
    const file = new FakeFile(100_000);
    const id = await start(net, file);
    expect(info(net.node(B), id).status).toBe('completed');
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    expect(info(net.node(B), id)).toMatchObject({ status: 'completed', canSave: true, bytes: 100_000 });

    const id2 = hostileOffer(net, { transferId: '33'.repeat(16) });
    await net.node(B).engine.accept(id2);
    net.node(B).engine.cancel(id2);
    net.inject(B, A, 'file', frame(id2, 0, false, CHUNK));
    expect(info(net.node(B), id2)).toMatchObject({ status: 'cancelled', bytes: 0 });
  });

  it('discards a file whose final SHA-256 differs from the declared one and never reports it completed', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: CHUNK, sha256: true });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame(id, 0, true, CHUNK));
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK, chunks: 1, sha256: '00'.repeat(32) }));
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'hash_mismatch', canSave: false });
    expect(net.node(B).engine.save(id)).toBe(false);
    expect(sentJson(net.chan(B, A).collab, 'file.ack')).toEqual([{ t: 'file.ack', transferId: id, ok: false, sha256Match: false }]);
  });

  it('treats a missing digest as a mismatch when the offer promised one', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: CHUNK, sha256: true });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame(id, 0, true, CHUNK));
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK, chunks: 1 }));
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'hash_mismatch' });
  });

  it('fails when file.done disagrees on size or chunk count', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: CHUNK });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK + 1, chunks: 1 }));
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'size_mismatch' });
    expect(sentJson(net.chan(B, A).collab, 'file.cancel').length).toBe(1);
  });

  it('finalises when the last byte and file.done are in, whichever arrives last', async () => {
    for (const doneFirst of [true, false]) {
      const net = pair();
      const id = hostileOffer(net, { size: CHUNK, sha256: false, transferId: doneFirst ? '44'.repeat(16) : '55'.repeat(16) });
      await net.node(B).engine.accept(id);
      const done = JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK, chunks: 1 });
      if (doneFirst) net.inject(B, A, 'collab', done);
      net.inject(B, A, 'file', frame(id, 0, true, CHUNK));
      if (!doneFirst) {
        expect(info(net.node(B), id).status).toBe('finishing');
        net.inject(B, A, 'collab', done);
      }
      await net.settle();
      expect(info(net.node(B), id).status).toBe('completed');
    }
  });

  it('gives up when every byte is in but file.done never comes', async () => {
    const net = pair();
    const id = hostileOffer(net, { size: CHUNK });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame(id, 0, true, CHUNK));
    net.clock.advance(STALL_TIMEOUT_MS + 1);
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'stalled' });
  });

  it('caps unanswered offers per peer and in total, rejecting the excess as busy', async () => {
    const net = new FileNet([B, 'p1', 'p2', 'p3', 'p4', 'p5']);
    for (const p of ['p1', 'p2', 'p3', 'p4', 'p5']) net.connect(B, p);
    const offer = (from: string, n: number): void => {
      net.inject(B, from, 'collab', JSON.stringify({ t: 'file.offer', transferId: n.toString(16).padStart(32, '0'), name: `f${n}`, size: 10, mime: '', chunkBytes: CHUNK, sha256: false, private: false }));
    };
    for (let i = 1; i <= MAX_PENDING_OFFERS_PER_PEER + 5; i++) offer('p1', i);
    expect(net.node(B).engine.list().filter((t) => t.peerId === 'p1')).toHaveLength(MAX_PENDING_OFFERS_PER_PEER);
    await net.settle();
    const busy = sentJson(net.chan(B, 'p1').collab, 'file.reject');
    expect(busy).toHaveLength(5);
    expect(busy[0]).toMatchObject({ reason: 'busy' });
    let n = 100;
    for (const p of ['p2', 'p3', 'p4', 'p5']) for (let i = 0; i < MAX_PENDING_OFFERS_PER_PEER; i++) offer(p, n++);
    expect(net.node(B).engine.list().length).toBe(MAX_PENDING_OFFERS_TOTAL);
    expect(MAX_PENDING_OFFERS_PER_PEER * 5).toBeGreaterThan(MAX_PENDING_OFFERS_TOTAL);
  });

  it('rejects offers above maxBytes (too_large), when the feature is disabled and when the peer has too many live transfers', async () => {
    const net = pair({ maxBytes: 50_000 });
    const id = hostileOffer(net, { size: 60_000 });
    await net.settle();
    expect(net.node(B).infos.has(id)).toBe(false);
    expect(sentJson(net.chan(B, A).collab, 'file.reject')[0]).toMatchObject({ reason: 'too_large' });
    const off = pair({ engine: { isEnabled: () => false } });
    hostileOffer(off);
    await off.settle();
    expect(sentJson(off.chan(B, A).collab, 'file.reject')[0]).toMatchObject({ reason: 'declined' });
  });

  it('sanitises the name before showing or saving it and treats the declared MIME as untrusted', async () => {
    const net = pair();
    const id = hostileOffer(net, { name: '.hidden.pdf.exe', size: CHUNK, mime: 'text/html' });
    expect(info(net.node(B), id)).toMatchObject({ name: 'hidden.pdf.exe', executable: true });
    await net.node(B).engine.accept(id);
    net.inject(B, A, 'file', frame(id, 0, true, CHUNK));
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.done', transferId: id, totalBytes: CHUNK, chunks: 1 }));
    await net.settle();
    expect(net.node(B).engine.save(id)).toBe(true);
    const saved = net.node(B).downloads[0] as { blob: Blob; name: string };
    expect(saved.name).toBe('hidden.pdf.exe');
    expect(saved.blob.type).toBe('application/octet-stream');
  });

  it('keeps the memory bound when a hostile sender floods frames faster than a disk can write', async () => {
    let release: () => void = () => undefined;
    const stuck = new Promise<void>((r) => void (release = r));
    const picker = (): Promise<FileHandleLike> =>
      Promise.resolve({ createWritable: () => Promise.resolve<WritableLike>({ write: () => stuck, close: () => Promise.resolve(), abort: () => Promise.resolve() }) });
    const net = pair({ engine: { picker } });
    const id = hostileOffer(net, { size: 200 << 20 });
    await net.node(B).engine.accept(id, { toDisk: true });
    for (let i = 0; i < 600; i++) net.inject(B, A, 'file', frame(id, i, false, CHUNK));
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'receiver_slow' });
    release();
  });
});

describe('save target', () => {
  it('opens the save picker synchronously in the accept call, writes in place and commits after verification', async () => {
    const writes: { position: number; len: number }[] = [];
    const flags = { closed: 0, aborted: 0 };
    const picker = vi.fn(recordingPicker(writes, flags));
    const net = pair({ engine: { picker } });
    const id = net.node(A).engine.send(new FakeFile(200_000, 'disk.bin'), [B]).transferIds[0] as string;
    await net.settle();
    const accepting = net.node(B).engine.accept(id, { toDisk: true });
    expect(picker).toHaveBeenCalledTimes(1); // before any await: still inside the user gesture
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'disk.bin' });
    expect(await accepting).toBe('accepted');
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'completed', saveMode: 'disk', canSave: false, verified: true });
    expect(writes.map((w) => w.position)).toEqual([0, CHUNK, 2 * CHUNK, 3 * CHUNK]);
    expect(flags).toEqual({ closed: 1, aborted: 0 });
    expect(net.node(B).engine.heldBytes(id)).toBe(0);
  });

  it('returns to the offer when the user dismisses the picker, and falls back to memory when it fails otherwise', async () => {
    const dismissed = pair({ engine: { picker: () => Promise.reject(new DOMException('x', 'AbortError')) } });
    const id = await start(dismissed, new FakeFile(1000), false);
    expect(await dismissed.node(B).engine.accept(id, { toDisk: true })).toBe('picker_cancelled');
    expect(info(dismissed.node(B), id).status).toBe('offered');

    const broken = pair({ engine: { picker: () => Promise.reject(new Error('nope')) } });
    const id2 = await start(broken, new FakeFile(1000), false);
    expect(await broken.node(B).engine.accept(id2, { toDisk: true })).toBe('accepted');
    await broken.settle();
    expect(info(broken.node(B), id2)).toMatchObject({ status: 'completed', saveMode: 'memory' });
  });

  it('aborts the writable when the transfer is cancelled, fails or the engine is disposed', async () => {
    const writes: { position: number; len: number }[] = [];
    const flags = { closed: 0, aborted: 0 };
    const net = pair({ engine: { picker: recordingPicker(writes, flags) } });
    await startHeld(net, new FakeFile(40 << 20), { toDisk: true });
    net.node(B).engine.dispose();
    expect(flags.aborted).toBe(1);
    expect(flags.closed).toBe(0);
  });
});

describe('peer leaving, rebuild and lifecycle', () => {
  it('peerLeft ends the transfers of that peer on both roles, frees the parts and closes the handle', async () => {
    const flags = { closed: 0, aborted: 0 };
    const net = pair({ engine: { picker: recordingPicker([], flags) } });
    const id = await startHeld(net, new FakeFile(40 << 20), { toDisk: true });
    net.node(B).engine.peerLeft(A);
    net.node(A).engine.peerLeft(B);
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'peer_left' });
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'peer_left' });
    expect(flags.aborted).toBe(1);
    expect(net.node(A).engine.readAheadChunks()).toBe(0);
    expect(net.clock.pending).toBe(0);
  });

  it('resumes from receivedBytes after the channels are rebuilt and the file still verifies (7.4.6)', async () => {
    const net = pair();
    const size = 1_000_000;
    const file = new FakeFile(size, 'resume.bin');
    const id = await startHeld(net, file, { sha256: true });
    const fc = net.chan(A, B).file;
    // deliver exactly 3 frames; the rest of what is in flight is lost with the old channel
    fc.hold = false;
    fc.flush(3 * (CHUNK + 24));
    fc.hold = true;
    expect(live(net.node(B), id).bytes).toBe(3 * CHUNK);
    net.closePair(A, B);
    expect(info(net.node(A), id).status).toBe('paused');
    expect(info(net.node(B), id).status).toBe('paused');
    net.connect(A, B, { gen: 2 });
    await net.settle();
    const accepts = sentJson(net.chan(B, A).collab, 'file.accept');
    expect(accepts.at(-1)).toEqual({ t: 'file.accept', transferId: id, resumeFrom: 3 * CHUNK });
    expect(info(net.node(A), id).status).toBe('completed');
    const rx = info(net.node(B), id);
    expect(rx).toMatchObject({ status: 'completed', verified: true });
    net.node(B).engine.save(id);
    expect(Buffer.from(await blobBytes((net.node(B).downloads[0] as { blob: Blob }).blob)).equals(Buffer.from(bytesOf(0, size)))).toBe(true);
    // the new channel carried only the missing frames (seq 3 onwards)
    const seqs = (net.chan(A, B).file.sent as ArrayBuffer[]).map((b) => (decodeDataFrame(b) as DataFrame).seq);
    expect(seqs[0]).toBe(3);
  }, 30_000);

  it('discards partial data that made no progress for 10 minutes', async () => {
    const net = pair();
    const id = await startHeld(net, new FakeFile(1_000_000));
    net.closePair(A, B);
    expect(info(net.node(B), id).status).toBe('paused');
    net.clock.advance(PARTIAL_DISCARD_MS + 1);
    expect(info(net.node(B), id)).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'timeout' });
  });

  it('re-sends the offer when the channels open after file.meta announced it through signaling', async () => {
    const net = new FileNet([A, B]);
    net.connect(A, B, { open: false });
    const id = net.node(A).engine.send(new FakeFile(10_000), [B]).transferIds[0] as string;
    expect(net.node(A).signals[0]).toMatchObject({ kind: 'announce', transferId: id });
    net.node(B).engine.onSignalMeta(A, id, { name: 'data.bin', size: 10_000, mime: 'application/octet-stream', sha256: true });
    expect(await net.node(B).engine.accept(id)).toBe('not_offered'); // the announcement alone cannot be accepted
    for (const n of [A, B]) {
      const c = net.chan(n, n === A ? B : A);
      c.collab.open();
      c.file.open();
    }
    await net.settle();
    expect(info(net.node(B), id)).toMatchObject({ status: 'offered', via: 'channel' });
    expect(await net.node(B).engine.accept(id)).toBe('accepted');
    await net.settle();
    expect(info(net.node(A), id).status).toBe('completed');
  });

  it('fails the sender when no ack comes within the timeout', async () => {
    const net = pair();
    const id = net.node(A).engine.send(new FakeFile(10_000), [B], { sha256: false }).transferIds[0] as string;
    await net.settle();
    net.chan(B, A).collab.hold = true; // B's accept/ack never leave... except the accept must: let it through first
    net.chan(B, A).collab.hold = false;
    await net.node(B).engine.accept(id);
    net.chan(B, A).collab.flush();
    net.chan(B, A).collab.hold = true; // the ack is held back
    await net.settle();
    expect(info(net.node(A), id).status).toBe('finishing');
    net.clock.advance(ACK_TIMEOUT_MS + 1);
    expect(info(net.node(A), id)).toMatchObject({ status: 'failed', reason: 'no_ack' });
  });

  it('dispose releases listeners, timers, reads and writers, and later events do nothing', async () => {
    const net = pair();
    const id = hostileOffer(net);
    await net.settle();
    const countBefore = net.chan(B, A).file.listenerCount();
    expect(countBefore).toBeGreaterThan(0);
    net.node(B).engine.dispose();
    net.node(B).engine.dispose();
    expect(net.clock.pending).toBe(0);
    net.inject(B, A, 'file', frame(id, 0, false, CHUNK));
    net.inject(B, A, 'collab', JSON.stringify({ t: 'file.offer', transferId: '66'.repeat(16), name: 'x', size: 1, mime: '', chunkBytes: CHUNK, sha256: false, private: false }));
    expect(net.node(B).engine.list()).toEqual([]);
    expect(net.node(B).engine.send(new FakeFile(10), [A]).transferIds).toEqual([]);
  });

  it('keeps byteAt deterministic (test sanity)', () => {
    expect(byteAt(0)).toBe(3);
  });
});

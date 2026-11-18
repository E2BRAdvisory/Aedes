import { describe, expect, it } from 'vitest';
import { MuxError } from './DataChannelMux';
import { FileNet } from './testing/fileNet';

const A = 'peer-a';
const B = 'peer-b';

function rig() {
  const net = new FileNet([A, B]);
  net.connect(A, B);
  const mux = net.node(A).mux;
  const file = net.chan(A, B).file;
  return { net, mux, file };
}

describe('DataChannelMux additions of P5-T04', () => {
  it('fileFrameBytes follows maxMessageSize, capped at 64 KiB; unknown peers give null', () => {
    const { net, mux } = rig();
    expect(mux.fileFrameBytes(B)).toBe(65_536);
    net.sess(A, B).maxMessageSize = 30_000;
    expect(mux.fileFrameBytes(B)).toBe(30_000);
    net.sess(A, B).maxMessageSize = null;
    expect(mux.fileFrameBytes(B)).toBe(65_536);
    expect(mux.fileFrameBytes('nobody')).toBeNull();
  });

  it('whenDrained resolves at once under the low threshold and otherwise on bufferedamountlow, without polling', async () => {
    const { mux, file } = rig();
    await expect(mux.whenDrained(B)).resolves.toBeUndefined();
    file.bufferedAmount = 5 << 20;
    let done = false;
    const p = mux.whenDrained(B).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    file.bufferedAmount = 100;
    file.fire('bufferedamountlow');
    await p;
    expect(done).toBe(true);
  });

  it('whenDrained rejects when the channel goes away, and when there is no open channel', async () => {
    const { net, mux, file } = rig();
    file.bufferedAmount = 5 << 20;
    const p = mux.whenDrained(B);
    net.closePair(A, B);
    await expect(p).rejects.toBeInstanceOf(MuxError);
    await expect(p).rejects.toMatchObject({ code: 'closed' });
    await expect(mux.whenDrained(B)).rejects.toMatchObject({ code: 'not_open' });
    await expect(mux.whenDrained('nobody')).rejects.toMatchObject({ code: 'unknown_peer' });
  });

  it('detach rejects pending whenDrained waiters', async () => {
    const { mux, file } = rig();
    file.bufferedAmount = 5 << 20;
    const p = mux.whenDrained(B);
    mux.detach(B);
    await expect(p).rejects.toMatchObject({ code: 'closed' });
  });

  it('an aborted whenDrained wait leaves no waiter in the mux', async () => {
    const { mux, file } = rig();
    file.bufferedAmount = 5 << 20;
    const ctl = new AbortController();
    const p = mux.whenDrained(B, 'file', ctl.signal);
    const waiters = (): number => {
      const peers = (mux as unknown as { peers: Map<string, { channels: { file?: { drainWaiters: unknown[] } } }> }).peers;
      return peers.get(B)?.channels.file?.drainWaiters.length ?? -1;
    };
    expect(waiters()).toBe(1);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'closed' });
    expect(waiters()).toBe(0);
    await expect(mux.whenDrained(B, 'file', ctl.signal)).rejects.toMatchObject({ code: 'closed' });
    expect(waiters()).toBe(0);
  });
});

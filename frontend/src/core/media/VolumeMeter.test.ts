import { describe, expect, it } from 'vitest';

import { VolumeMeter } from './VolumeMeter';
import { FakeAudioContext, FakeStream, FakeTimers, FakeTrack, FakeWorkletNode } from './testing/fakes';

function setup(worklet: boolean) {
  const ctxs: FakeAudioContext[] = [];
  const levels: number[] = [];
  const timers = new FakeTimers();
  const nodes: FakeWorkletNode[] = [];
  const released: unknown[] = [];
  const meter = new VolumeMeter({
    createContext: () => {
      const c = new FakeAudioContext();
      if (!worklet) c.audioWorklet = undefined;
      ctxs.push(c);
      return c.asContext();
    },
    createWorkletNode: () => {
      const n = new FakeWorkletNode();
      nodes.push(n);
      return n as unknown as AudioWorkletNode;
    },
    onLevel: (l) => levels.push(l),
    onContextReleased: (c) => released.push(c),
    timers,
  });
  const track = new FakeTrack('audio');
  const stream = new FakeStream([track]).asStream();
  return { meter, ctxs, levels, timers, nodes, track, stream, released };
}

describe('VolumeMeter', () => {
  it('worklet path: forwards numeric levels, detach stops the processor and closes the context', async () => {
    const s = setup(true);
    await s.meter.attach(s.track.asTrack(), s.stream);
    expect(s.ctxs[0]?.modules).toEqual(['/worklets/volume-meter.js']);
    s.nodes[0]?.port.emit(0.4);
    s.nodes[0]?.port.emit('junk');
    expect(s.levels).toEqual([0.4]);
    s.meter.detach();
    expect(s.nodes[0]?.port.sent).toEqual(['stop']);
    expect(s.nodes[0]?.port.onmessage).toBeNull();
    expect(s.ctxs[0]?.closed).toBe(false);
    s.meter.dispose();
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.levels.at(-1)).toBe(0);
    expect(s.released).toHaveLength(1);
    s.meter.detach();
    expect(s.levels.filter((l) => l === 0)).toHaveLength(1);
  });

  it('fallback path: analyser polled at 10 Hz, zero timers left after detach', async () => {
    const s = setup(false);
    await s.meter.attach(s.track.asTrack(), s.stream);
    s.timers.advance(300);
    expect(s.levels).toHaveLength(3);
    expect(s.levels[0]).toBeCloseTo(0.5);
    expect(s.timers.pendingCount).toBe(1);
    s.meter.detach();
    expect(s.timers.pendingCount).toBe(0);
    s.timers.advance(1000);
    expect(s.levels.filter((l) => l > 0)).toHaveLength(3);
  });

  it('falls back to the analyser when the worklet module fails to load', async () => {
    const s = setup(true);
    s.ctxs.length = 0;
    const meter = new VolumeMeter({
      createContext: () => {
        const c = new FakeAudioContext();
        c.audioWorklet = { addModule: () => Promise.reject(new Error('404')) };
        s.ctxs.push(c);
        return c.asContext();
      },
      onLevel: () => undefined,
      timers: s.timers,
    });
    await meter.attach(s.track.asTrack(), s.stream);
    expect(s.ctxs[0]?.analysers).toHaveLength(1);
    meter.detach();
    expect(s.timers.pendingCount).toBe(0);
  });

  it('detach while the worklet module loads leaves nothing connected', async () => {
    const s = setup(true);
    const p = s.meter.attach(s.track.asTrack(), s.stream);
    s.meter.detach();
    await p;
    expect(s.nodes).toHaveLength(0);
    expect(s.meter.active).toBe(false);
    s.meter.dispose();
    expect(s.ctxs[0]?.closed).toBe(true);
  });

  it('a newer attach replaces the older one and an ended track is not measured', async () => {
    const s = setup(true);
    await s.meter.attach(s.track.asTrack(), s.stream);
    await s.meter.attach(s.track.asTrack(), s.stream);
    expect(s.ctxs).toHaveLength(1);
    s.meter.detach();
    s.track.stop();
    await s.meter.attach(s.track.asTrack(), s.stream);
    expect(s.meter.active).toBe(false);
  });

  it('three attaches share one context and disconnect the previous nodes', async () => {
    const s = setup(true);
    for (let i = 0; i < 3; i++) await s.meter.attach(s.track.asTrack(), s.stream);
    expect(s.ctxs).toHaveLength(1);
    expect(s.ctxs[0]?.modules).toHaveLength(1);
    expect(s.nodes).toHaveLength(3);
    expect(s.nodes.slice(0, 2).every((n) => n.disconnected)).toBe(true);
    expect(s.ctxs[0]?.sources.slice(0, 2).every((n) => n.disconnected)).toBe(true);
    s.meter.dispose();
    s.meter.dispose();
    expect(s.released).toHaveLength(1);
    await s.meter.attach(s.track.asTrack(), s.stream);
    expect(s.ctxs).toHaveLength(1);
  });

  it('attach never rejects: a context that throws InvalidStateError leaves the meter idle at level 0', async () => {
    const levels: number[] = [];
    const meter = new VolumeMeter({
      createContext: () => {
        const c = new FakeAudioContext();
        c.createMediaStreamSource = () => {
          throw new DOMException('closed', 'InvalidStateError');
        };
        return c.asContext();
      },
      onLevel: (l) => levels.push(l),
    });
    const track = new FakeTrack('audio');
    await expect(meter.attach(track.asTrack(), new FakeStream([track]).asStream())).resolves.toBeUndefined();
    expect(meter.active).toBe(false);
    expect(levels.at(-1)).toBe(0);
  });
});

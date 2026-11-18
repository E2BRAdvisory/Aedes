import { describe, expect, it } from 'vitest';

import { EventBus } from '../events/EventBus';
import { LocalMedia, type LocalMediaOptions } from './LocalMedia';
import { SinkController } from './sinkId';
import { FakeAudioContext, FakeEventTarget, FakeMediaDevices, FakeTimers, FakeTrack, info } from './testing/fakes';
import type { CamProcessor, TransceiverRole } from './types';

class FakeProcessor implements CamProcessor {
  hold = false;
  holdsRaw(): boolean { return this.hold; }
  attached: FakeTrack[] = [];
  detaches = 0;
  publish: ((t: MediaStreamTrack | null) => void) | null = null;
  attach(raw: MediaStreamTrack, publish: (t: MediaStreamTrack | null) => void): void {
    this.attached.push(raw as unknown as FakeTrack);
    this.publish = publish;
  }
  detach(): void { this.detaches++; }
}

function setup(over: Partial<LocalMediaOptions> = {}) {
  const md = new FakeMediaDevices();
  md.devices = [info('audioinput', 'mic1'), info('videoinput', 'cam1'), info('videoinput', 'cam2')];
  const bus = new EventBus();
  const changes: [TransceiverRole, FakeTrack | null][] = [];
  const locals: { stream: unknown }[] = [];
  bus.on('media.local', (p) => { if (p.role === 'cam') locals.push({ stream: p.stream }); });
  const lm = new LocalMedia({
    bus,
    sink: new SinkController({ target: new FakeEventTarget() }),
    mediaDevices: md.asDevices(),
    timers: new FakeTimers(),
    createAudioContext: () => new FakeAudioContext().asContext(),
    onTrackChange: (role, track) => changes.push([role, track as unknown as FakeTrack | null]),
    ...over,
  });
  return { md, lm, changes, locals };
}

const camChanges = (c: [TransceiverRole, FakeTrack | null][]): (FakeTrack | null)[] => c.filter(([r]) => r === 'cam').map(([, t]) => t);

describe('LocalMedia camera processor hook (virtual background)', () => {
  it('attaches after the raw track was published; the processed track replaces it through the same port', async () => {
    const p = new FakeProcessor();
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    const raw = camChanges(s.changes)[0];
    expect(p.attached).toEqual([raw]);
    const out = new FakeTrack('video', 'processed');
    p.publish?.(out.asTrack());
    expect(camChanges(s.changes)).toEqual([raw, out]);
    p.publish?.(null); // revert
    expect(camChanges(s.changes)).toEqual([raw, out, raw]);
    expect(raw?.readyState).toBe('live');
    s.lm.dispose();
  });

  it('camera switch: the new raw track is published first, then the processor re-attaches; a late publish for the old raw track is ignored', async () => {
    const p = new FakeProcessor();
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    const raw1 = p.attached[0];
    const stalePublish = p.publish;
    await s.lm.selectDevice('cam', 'cam2');
    const raw2 = p.attached[1];
    expect(raw2).not.toBe(raw1);
    expect(camChanges(s.changes)).toEqual([raw1, raw2]);
    expect(raw1?.readyState).toBe('ended'); // LocalMedia stops the raw track it owns
    const n = camChanges(s.changes).length;
    stalePublish?.(new FakeTrack('video', 'old-out').asTrack());
    expect(camChanges(s.changes)).toHaveLength(n);
    s.lm.dispose();
  });

  it('stopCam and dispose detach the processor and publish null', async () => {
    const p = new FakeProcessor();
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    s.lm.stopCam();
    expect(p.detaches).toBe(1);
    expect(camChanges(s.changes).at(-1)).toBeNull();
    await s.lm.startCam('cam1');
    s.lm.dispose();
    expect(p.detaches).toBe(2);
    const late = new FakeTrack('video', 'late');
    p.publish?.(late.asTrack());
    expect(camChanges(s.changes).at(-1)).toBeNull(); // nothing published after dispose
  });

  it('setCamProcessor on a live camera: raw republished, previous detached, new attached; null removes it', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    const raw = camChanges(s.changes)[0];
    const a = new FakeProcessor();
    s.lm.setCamProcessor(a);
    expect(a.attached).toEqual([raw]);
    const b = new FakeProcessor();
    s.lm.setCamProcessor(b);
    expect(camChanges(s.changes).at(-1)).toBe(raw);
    expect(a.detaches).toBe(1);
    expect(b.attached).toEqual([raw]);
    s.lm.setCamProcessor(null);
    expect(b.detaches).toBe(1);
    s.lm.setCamProcessor(null); // idempotent
    expect(b.detaches).toBe(1);
    s.lm.dispose();
  });

  it('without a processor nothing changes (raw track only)', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    expect(camChanges(s.changes)).toHaveLength(1);
    s.lm.dispose();
  });

  it('effect configured: the raw camera is NOT published at camera start; only the first processed frame (or a failure) reaches the port', async () => {
    const p = new FakeProcessor();
    p.hold = true;
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    expect(camChanges(s.changes)).toEqual([]);
    expect(p.attached).toHaveLength(1);
    expect(s.locals).toHaveLength(1); // the local preview still gets the stream
    const out = new FakeTrack('video', 'processed');
    p.publish?.(out.asTrack());
    expect(camChanges(s.changes)).toEqual([out]);
    s.lm.dispose();
  });

  it('effect configured, processor fails: the raw track is published exactly once', async () => {
    const p = new FakeProcessor();
    p.hold = true;
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    const raw = p.attached[0];
    p.hold = false;
    p.publish?.(null);
    expect(camChanges(s.changes)).toEqual([raw]);
    s.lm.dispose();
  });

  it('camera switch with the effect on: the new raw track never reaches the port', async () => {
    const p = new FakeProcessor();
    p.hold = true;
    const s = setup({ camProcessor: p });
    await s.lm.startCam('cam1');
    const out1 = new FakeTrack('video', 'out1');
    p.publish?.(out1.asTrack());
    await s.lm.selectDevice('cam', 'cam2');
    const raw2 = p.attached[1];
    expect(camChanges(s.changes)).toEqual([out1]);
    expect(camChanges(s.changes)).not.toContain(raw2);
    const out2 = new FakeTrack('video', 'out2');
    p.publish?.(out2.asTrack());
    expect(camChanges(s.changes)).toEqual([out1, out2]);
    s.lm.dispose();
  });

  it('setCamProcessor with a processor that holds the raw camera: the raw track is not republished', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    const raw = camChanges(s.changes)[0];
    const a = new FakeProcessor();
    a.hold = true;
    s.lm.setCamProcessor(a); // installed on a live camera with an effect configured
    expect(camChanges(s.changes)).toEqual([raw]); // no second raw publication (it was already on the sender)
    expect(a.attached).toEqual([raw]);
    const out = new FakeTrack('video', 'out');
    a.publish?.(out.asTrack());
    const b = new FakeProcessor();
    b.hold = true;
    s.lm.setCamProcessor(b); // replacement while the first one's output is on the sender: no raw leak
    expect(camChanges(s.changes)).toEqual([raw, out]);
    expect(a.detaches).toBe(1);
    expect(b.attached).toEqual([raw]);
    const c = new FakeProcessor(); // a processor that does not hold: raw republished as before
    s.lm.setCamProcessor(c);
    expect(camChanges(s.changes).at(-1)).toBe(raw);
    s.lm.dispose();
  });
});

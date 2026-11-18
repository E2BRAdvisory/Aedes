import { describe, expect, it } from 'vitest';

import { FakeTimers, FakeTrack } from '../testing/fakes';
import type { BitmapSource } from './safariFallback';
import type { VbgErrorCode } from './messages';
import { VbgPipeline, type FallbackLike, type InsertableStreams, type VbgImage, type VbgPipelineDeps, type VbgPipelineOptions, type VbgRevertReason, type WorkerLike } from './VbgPipeline';

class FakeWorker implements WorkerLike {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  posted: { message: Record<string, unknown>; transfer: unknown[] | undefined }[] = [];
  terminated = false;
  failPost: 'never' | 'init' | 'config' | 'always' = 'never';
  postMessage(message: unknown, transfer?: Transferable[]): void {
    const m = message as Record<string, unknown>;
    if (this.failPost === 'always' || this.failPost === m['type']) throw new Error('DataCloneError');
    this.posted.push({ message: m, transfer });
  }
  terminate(): void { this.terminated = true; }
  emit(data: unknown): void { this.onmessage?.({ data }); }
}

function setup(over: { streams?: 'ok' | 'none' | 'throw'; fallback?: 'ok' | 'none'; deferWorker?: boolean; workerFail?: 'init'; opts?: Partial<VbgPipelineOptions> } = {}) {
  const timers = new FakeTimers();
  const workers: FakeWorker[] = [];
  const outputs: FakeTrack[] = [];
  const closed: unknown[] = [];
  const reverts: VbgRevertReason[] = [];
  const statuses: string[] = [];
  const log: string[] = [];
  const published: (FakeTrack | null)[] = [];
  const fb = { starts: [] as { raw: unknown; mode: string; image: BitmapSource | null }[], configs: [] as { mode: string; image: BitmapSource | null }[], stops: 0, tracks: [] as FakeTrack[], fire: (code: VbgErrorCode): void => { fbOnError(code); }, startImpl: null as null | (() => Promise<MediaStreamTrack>) };
  let fbOnError: (code: VbgErrorCode) => void = () => undefined;
  let pendingWorker: ((w: WorkerLike) => void) | null = null;
  let rejectWorker: ((e: Error) => void) | null = null;
  const deps: VbgPipelineDeps = {
    timers,
    now: () => timers.now,
    closeBitmap: (b) => closed.push(b),
    createWorker: () => {
      const w = new FakeWorker();
      w.failPost = over.workerFail ?? 'never';
      workers.push(w);
      if (over.deferWorker === true) return new Promise<WorkerLike>((res, rej) => { pendingWorker = res; rejectWorker = rej; });
      return Promise.resolve(w);
    },
    createStreams: () => {
      if (over.streams === 'none') return null;
      if (over.streams === 'throw') throw new Error('MediaStreamTrackProcessor failed');
      const output = new FakeTrack('video', 'vbg');
      output.stop = () => { log.push('output.stop'); output.readyState = 'ended'; };
      outputs.push(output);
      return { readable: { r: 1 }, writable: { w: 1 }, output: output.asTrack() } satisfies InsertableStreams;
    },
    createFallback: (o) => {
      if (over.fallback === 'none') return null;
      fbOnError = o.onError;
      const f: FallbackLike = {
        start: (raw, mode, image) => {
          fb.starts.push({ raw, mode, image });
          if (fb.startImpl !== null) return fb.startImpl();
          const t = new FakeTrack('video', 'fb');
          fb.tracks.push(t);
          return Promise.resolve(t.asTrack());
        },
        setConfig: (mode, image) => { fb.configs.push({ mode, image }); },
        stop: () => { fb.stops++; },
      };
      return f;
    },
  };
  const p = new VbgPipeline({ deps, onRevert: (r) => { log.push('revert'); reverts.push(r); }, onStatus: (s) => statuses.push(s), ...over.opts });
  const raw = new FakeTrack('video', 'cam');
  const publish = (t: MediaStreamTrack | null): void => { log.push(t === null ? 'publish(raw)' : 'publish(out)'); published.push(t as unknown as FakeTrack | null); };
  const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { p, timers, workers, outputs, closed, reverts, statuses, log, published, raw, publish, flush, fb, resolveWorker: (w: WorkerLike) => pendingWorker?.(w), rejectWorker: (e: Error) => rejectWorker?.(e) };
}

const img = (): VbgImage => ({ bitmap: { tag: Math.random() }, width: 100, height: 50 });

async function activeBlur(s: ReturnType<typeof setup>): Promise<FakeWorker> {
  s.p.setConfig('blur');
  s.p.attach(s.raw.asTrack(), s.publish);
  await s.flush();
  const w = s.workers.at(-1);
  if (w === undefined) throw new Error('no worker');
  w.emit({ type: 'ready' });
  return w;
}

describe('VbgPipeline (worker path)', () => {
  it('does nothing while the mode is off; starts on setConfig and publishes the output when the worker is ready', async () => {
    const s = setup();
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.workers).toHaveLength(0);
    s.p.setConfig('blur');
    await s.flush();
    const w = s.workers[0];
    expect(w?.posted[0]?.message).toMatchObject({ type: 'init', modelUrl: '/vbg/selfie_segmenter.tflite', wasmBase: '/vbg/wasm', mode: 'blur', fps: 15, maxHeight: 720, blurPx: 12, image: null });
    expect(w?.posted[0]?.transfer).toHaveLength(2);
    expect(s.p.status).toBe('loading');
    expect(s.published).toEqual([]); // raw stays on the sender until the effect is ready
    w?.emit({ type: 'ready' });
    expect(s.published).toEqual([s.outputs[0]]);
    expect(s.p.status).toBe('active');
  });

  it('caps iOS at 480p', async () => {
    const s = setup({ opts: { ios: true } });
    await activeBlur(s);
    expect(s.workers[0]?.posted[0]?.message['maxHeight']).toBe(480);
  });

  it('worker crash: raw track back first, then teardown, then one notification; mode off', async () => {
    const s = setup();
    const w = await activeBlur(s);
    w.onerror?.(new Event('error'));
    expect(s.log).toEqual(['publish(out)', 'publish(raw)', 'output.stop', 'revert']);
    expect(w.terminated).toBe(true);
    expect(s.reverts).toEqual(['internal']);
    expect(s.p.status).toBe('error');
    expect(s.p.currentMode).toBe('off');
    w.onerror?.(new Event('error')); // handlers were removed: no second revert
    expect(s.reverts).toHaveLength(1);
  });

  it.each([['gpu'], ['model'], ['frame']] as const)('worker error message %s reverts with that code', async (code) => {
    const s = setup();
    const w = await activeBlur(s);
    w.emit({ type: 'error', code });
    expect(s.reverts).toEqual([code]);
  });

  it('an invalid message from the worker is a failure, not something to interpret', async () => {
    const s = setup();
    const w = await activeBlur(s);
    w.emit({ type: 'eval', code: '1' });
    expect(s.reverts).toEqual(['internal']);
  });

  it('messageerror and a postMessage failure revert', async () => {
    const s = setup();
    const w = await activeBlur(s);
    w.onmessageerror?.(new Event('messageerror'));
    expect(s.reverts).toEqual(['internal']);

    const s2 = setup({ workerFail: 'init' });
    s2.p.setConfig('blur');
    s2.p.attach(s2.raw.asTrack(), s2.publish);
    // the worker is created inside beginWorker: its init post fails
    await s2.flush();
    expect(s2.reverts).toEqual(['internal']);
    expect(s2.outputs[0]?.readyState).toBe('ended');
    expect(s2.workers[0]?.terminated).toBe(true);
  });

  it('a worker that never becomes ready reverts with model after the budget', async () => {
    const s = setup({ opts: { readyTimeoutMs: 5000 } });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    s.timers.advance(4999);
    expect(s.reverts).toEqual([]);
    s.timers.advance(2);
    expect(s.reverts).toEqual(['model']);
    expect(s.published).toEqual([null]);
    expect(s.workers[0]?.terminated).toBe(true);
    expect(s.timers.pendingCount).toBe(0);
  });

  it('createWorker rejecting, or createStreams throwing, reverts and leaves nothing running', async () => {
    const s = setup({ deferWorker: true });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    s.rejectWorker(new Error('manifest 404'));
    await s.flush();
    expect(s.reverts).toEqual(['internal']);
    expect(s.outputs[0]?.readyState).toBe('ended');

    const s2 = setup({ streams: 'throw' });
    s2.p.setConfig('blur');
    s2.p.attach(s2.raw.asTrack(), s2.publish);
    await s2.flush();
    expect(s2.reverts).toEqual(['internal']);
    expect(s2.workers).toHaveLength(0);
  });

  it('a "frame" error caused by the camera itself ending is not reported as an effect failure', async () => {
    const s = setup();
    const w = await activeBlur(s);
    s.raw.end(); // unplugged: LocalMedia handles it
    w.emit({ type: 'error', code: 'frame' });
    expect(s.reverts).toEqual([]);
    expect(w.terminated).toBe(true);
    expect(s.p.status).toBe('off');
  });

  it('camera switch with the effect on: the old output stays on the sender until the new first frame; stale events are ignored', async () => {
    const s = setup();
    const w1 = await activeBlur(s);
    const out1 = s.outputs[0];
    const raw2 = new FakeTrack('video', 'cam2');
    s.log.length = 0;
    // with the effect on LocalMedia holds the new raw track back: the pipeline must not publish anything on attach
    expect(s.p.holdsRaw()).toBe(true);
    s.p.attach(raw2.asTrack(), s.publish);
    expect(s.log).toEqual([]);
    expect(out1?.readyState).toBe('live'); // still what the peers see (frozen), never the new raw track
    w1.emit({ type: 'ready' }); // stale
    w1.emit({ type: 'error', code: 'gpu' }); // stale
    expect(s.reverts).toEqual([]);
    await s.flush();
    const w2 = s.workers[1];
    expect(s.p.status).toBe('loading');
    w2?.emit({ type: 'ready' });
    expect(s.log).toEqual(['publish(out)', 'output.stop']); // new output first, then the old one is released
    expect(s.published.at(-1)).toBe(s.outputs[1]);
    expect(w1.terminated).toBe(true);
    expect(s.p.status).toBe('active');
  });

  it('camera switch whose new session fails: the new raw track is published once, the old output released, the user warned', async () => {
    const s = setup();
    const w1 = await activeBlur(s);
    s.p.attach(new FakeTrack('video', 'cam2').asTrack(), s.publish);
    await s.flush();
    s.log.length = 0;
    s.workers[1]?.emit({ type: 'error', code: 'gpu' });
    expect(s.log).toEqual(['publish(raw)', 'output.stop', 'output.stop', 'revert']);
    expect(s.published.filter((t) => t === null)).toHaveLength(1);
    expect(w1.terminated).toBe(true);
    expect(s.reverts).toEqual(['gpu']);
  });

  it('camera start with an effect configured: nothing reaches the sender before the first frame; failure publishes the raw track once', async () => {
    const s = setup();
    s.p.setConfig('blur');
    expect(s.p.holdsRaw()).toBe(true);
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.published).toEqual([]);
    s.workers[0]?.emit({ type: 'error', code: 'model' });
    expect(s.published).toEqual([null]);
    expect(s.reverts).toEqual(['model']);
    expect(s.p.holdsRaw()).toBe(false);
  });

  it('holdsRaw is false with the effect off and after dispose', () => {
    const s = setup();
    expect(s.p.holdsRaw()).toBe(false);
    s.p.setConfig('blur');
    s.p.dispose();
    expect(s.p.holdsRaw()).toBe(false);
  });

  it('detach (camera stopped) tears the session down without notifying', async () => {
    const s = setup();
    const w = await activeBlur(s);
    s.p.detach();
    expect(w.terminated).toBe(true);
    expect(s.outputs[0]?.readyState).toBe('ended');
    expect(s.reverts).toEqual([]);
    expect(s.p.status).toBe('off');
    // turning the effect on with no camera waits for one
    s.p.setConfig('blur');
    await s.flush();
    expect(s.workers).toHaveLength(1);
  });

  it('switching to off puts the raw track back first and stops the worker', async () => {
    const s = setup();
    const w = await activeBlur(s);
    s.log.length = 0;
    s.p.setConfig('off');
    expect(s.log).toEqual(['publish(raw)', 'output.stop']);
    expect(w.terminated).toBe(true);
    expect(s.reverts).toEqual([]);
    expect(s.p.status).toBe('off');
  });

  it('turning off while the worker is still being created never leaves a worker or a generated track behind', async () => {
    const s = setup({ deferWorker: true });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    s.p.setConfig('off');
    const late = s.workers[0];
    if (late === undefined) throw new Error('worker not requested');
    s.resolveWorker(late);
    await s.flush();
    expect(late.terminated).toBe(true);
    expect(s.outputs[0]?.readyState).toBe('ended');
    expect(late.posted).toHaveLength(0);
  });

  it('blur <-> image reconfigures the running worker and closes the replaced bitmap', async () => {
    const s = setup();
    const w = await activeBlur(s);
    const a = img();
    s.p.setConfig('image', a);
    expect(w.posted.at(-1)?.message).toEqual({ type: 'config', mode: 'image', image: a.bitmap });
    const b = img();
    s.p.setConfig('image', b);
    expect(s.closed).toEqual([a.bitmap]);
    s.p.setConfig('blur');
    expect(w.posted.at(-1)?.message).toEqual({ type: 'config', mode: 'blur', image: null });
    expect(s.closed).toEqual([a.bitmap, b.bitmap]);
    expect(s.reverts).toEqual([]);
  });

  it('starts directly in image mode with the bitmap in init (not transferred: the pipeline keeps its copy)', async () => {
    const s = setup();
    const a = img();
    s.p.setConfig('image', a);
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    const init = s.workers[0]?.posted[0];
    expect(init?.message['image']).toBe(a.bitmap);
    expect(init?.message['mode']).toBe('image');
    expect(init?.transfer).toHaveLength(2);
  });

  it('image mode without an image reverts; a config failure reverts and closes everything', async () => {
    const s = setup();
    s.p.setConfig('image', null);
    expect(s.reverts).toEqual(['internal']);

    const s2 = setup();
    const w = await activeBlur(s2);
    w.failPost = 'config';
    const a = img();
    s2.p.setConfig('image', a);
    expect(s2.reverts).toEqual(['internal']);
    expect(s2.closed).toEqual([a.bitmap]);
    expect(w.terminated).toBe(true);
  });

  it('an image handed over with a non-image mode is closed, not kept', () => {
    const s = setup();
    const a = img();
    s.p.setConfig('blur', a);
    expect(s.closed).toEqual([a.bitmap]);
  });

  describe('RK-1: sustained qualityLimitationReason cpu', () => {
    it('switches the effect off only when cpu persists', async () => {
      const s = setup({ opts: { cpuPersistMs: 10_000 } });
      await activeBlur(s);
      s.p.reportQualityLimitation('cpu');
      s.timers.advance(6000);
      s.p.reportQualityLimitation('cpu');
      s.timers.advance(3000);
      s.p.reportQualityLimitation('none'); // recovered: the clock restarts
      s.timers.advance(2000);
      s.p.reportQualityLimitation('cpu');
      s.timers.advance(9000);
      s.p.reportQualityLimitation('cpu');
      expect(s.reverts).toEqual([]);
      s.timers.advance(1500);
      s.p.reportQualityLimitation('cpu');
      expect(s.reverts).toEqual(['cpu']);
      expect(s.published.at(-1)).toBeNull();
    });
    it('is ignored when no effect is running', () => {
      const s = setup();
      s.p.reportQualityLimitation('cpu');
      s.timers.advance(60_000);
      s.p.reportQualityLimitation('cpu');
      expect(s.reverts).toEqual([]);
    });
  });

  it('dispose: worker terminated, output stopped, bitmap closed, timers cleared, later calls inert', async () => {
    const s = setup();
    const a = img();
    s.p.setConfig('image', a);
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    const w = s.workers[0];
    s.p.dispose();
    expect(w?.terminated).toBe(true);
    expect(s.outputs[0]?.readyState).toBe('ended');
    expect(s.closed).toEqual([a.bitmap]);
    expect(s.timers.pendingCount).toBe(0);
    expect(w?.onmessage).toBeNull();
    w?.emit({ type: 'ready' });
    expect(s.published).toEqual([]);
    const b = img();
    s.p.setConfig('image', b);
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.closed).toEqual([a.bitmap, b.bitmap]);
    expect(s.workers).toHaveLength(1);
    s.p.dispose();
    expect(s.raw.readyState).toBe('live'); // the raw track belongs to LocalMedia
  });
});

describe('VbgPipeline (Safari fallback path)', () => {
  it('uses the fallback when the browser has no insertable streams and publishes its track', async () => {
    const s = setup({ streams: 'none' });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.workers).toHaveLength(0);
    expect(s.fb.starts[0]).toMatchObject({ mode: 'blur', image: null });
    expect(s.published).toEqual([s.fb.tracks[0]]);
    expect(s.p.status).toBe('active');
    s.p.setConfig('off');
    expect(s.published.at(-1)).toBeNull();
    expect(s.fb.stops).toBe(1);
  });

  it('a fallback that never produces a frame reverts with model after the budget and is stopped', async () => {
    const s = setup({ streams: 'none', opts: { readyTimeoutMs: 4000 } });
    s.fb.startImpl = () => new Promise(() => undefined);
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    s.timers.advance(3999);
    expect(s.reverts).toEqual([]);
    s.timers.advance(2);
    expect(s.reverts).toEqual(['model']);
    expect(s.fb.stops).toBe(1);
    expect(s.timers.pendingCount).toBe(0);
  });

  it('a runtime error of the fallback reverts; a failed start reverts with model; no fallback is unsupported', async () => {
    const s = setup({ streams: 'none' });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    s.fb.fire('frame');
    expect(s.reverts).toEqual(['frame']);
    expect(s.fb.stops).toBe(1);

    const s2 = setup({ streams: 'none' });
    s2.fb.startImpl = () => Promise.reject(new Error('model 404'));
    s2.p.setConfig('blur');
    s2.p.attach(s2.raw.asTrack(), s2.publish);
    await s2.flush();
    expect(s2.reverts).toEqual(['model']);

    const s3 = setup({ streams: 'none', fallback: 'none' });
    s3.p.setConfig('blur');
    s3.p.attach(s3.raw.asTrack(), s3.publish);
    await s3.flush();
    expect(s3.reverts).toEqual(['unsupported']);
  });

  it('a track that resolves after the session ended is stopped, not published', async () => {
    const s = setup({ streams: 'none' });
    let resolve: (t: MediaStreamTrack) => void = () => undefined;
    s.fb.startImpl = () => new Promise((r) => { resolve = r; });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    s.p.setConfig('off');
    const late = new FakeTrack('video', 'late');
    resolve(late.asTrack());
    await s.flush();
    expect(late.readyState).toBe('ended');
    expect(s.published.filter((t) => t !== null)).toEqual([]);
  });

  it('config changes go to the fallback', async () => {
    const s = setup({ streams: 'none' });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    const a = img();
    s.p.setConfig('image', a);
    expect(s.fb.configs.at(-1)).toMatchObject({ mode: 'image' });
  });
});

describe('review probes (adversarial sequences)', () => {
  it('P1 detach while createWorker in flight: no publish, worker terminated, output stopped', async () => {
    const s = setup({ deferWorker: true });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    s.p.detach();
    s.resolveWorker(s.workers[0] as WorkerLike);
    await s.flush();
    expect(s.published).toEqual([]);
    expect((s.workers[0] as FakeWorker).terminated).toBe(true);
    expect(s.outputs[0]?.readyState).toBe('ended');
  });
  it('P2 double attach: first session torn down, only second publishes', async () => {
    const s = setup();
    const w1 = await activeBlur(s);
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.outputs[0]?.readyState).toBe('live'); // kept on the sender until the second session delivers
    w1.emit({ type: 'ready' }); // stale
    expect(s.published).toHaveLength(1);
    s.workers[1]?.emit({ type: 'ready' });
    expect(s.published).toHaveLength(2);
    expect(w1.terminated).toBe(true);
    expect(s.outputs[0]?.readyState).toBe('ended');
  });
  it('P3 worker crash right after setConfig(image): one revert, image closed, raw back', async () => {
    const s = setup();
    const w = await activeBlur(s);
    const i = img();
    s.p.setConfig('image', i);
    w.onerror?.(new Event('error'));
    w.onerror?.(new Event('error'));
    expect(s.reverts).toEqual(['internal']);
    expect(s.closed).toContain(i.bitmap);
    expect(s.published.at(-1)).toBeNull();
  });
  it('P4 revert whose publish(null) throws: session still torn down', async () => {
    const s2 = setup();
    s2.p.setConfig('blur');
    s2.p.attach(s2.raw.asTrack(), (t) => { if (t === null) throw new Error('replaceTrack failed'); });
    await s2.flush();
    const w2 = s2.workers[0] as FakeWorker;
    w2.emit({ type: 'ready' });
    let threw = false;
    try { w2.onerror?.(new Event('error')); } catch { threw = true; }
    expect({ threw, terminated: w2.terminated, out: s2.outputs[0]?.readyState, reverts: s2.reverts }).toEqual({ threw: false, terminated: true, out: 'ended', reverts: ['internal'] });

  });
  it('P5 malformed worker message -> revert, no throw', async () => {
    const s = setup();
    const w = await activeBlur(s);
    expect(() => { w.emit({ type: 'ready', extra: 1 }); w.emit('garbage'); }).not.toThrow();
    expect(s.reverts).toEqual(['internal']);
  });
  it('P6 rapid setConfig blur/off/blur/image/off: no leaked worker or output', async () => {
    const s = setup();
    s.p.attach(s.raw.asTrack(), s.publish);
    const a = img(), b = img();
    s.p.setConfig('blur'); s.p.setConfig('off'); s.p.setConfig('blur'); s.p.setConfig('image', a); s.p.setConfig('image', b); s.p.setConfig('off');
    await s.flush();
    expect(s.workers.every((w) => w.terminated)).toBe(true);
    expect(s.outputs.every((o) => o.readyState === 'ended')).toBe(true);
    expect(s.closed).toEqual(expect.arrayContaining([a.bitmap, b.bitmap]));
    expect(s.published).toEqual([]);
  });

  it('a publish port that throws when the first frame arrives (worker or fallback) reverts without an unhandled rejection', async () => {
    const s = setup();
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), () => { throw new Error('replaceTrack failed'); });
    await s.flush();
    s.workers[0]?.emit({ type: 'ready' });
    expect(s.reverts).toEqual(['internal']);
    expect(s.workers[0]?.terminated).toBe(true);

    const f = setup({ streams: 'none' });
    f.p.setConfig('blur');
    f.p.attach(f.raw.asTrack(), () => { throw new Error('replaceTrack failed'); });
    await f.flush();
    await f.flush();
    expect(f.reverts).toEqual(['internal']);
    expect(f.fb.stops).toBe(1);
  });

  it('logs vbg.port_failed with the error name only when the port throws during a revert', async () => {
    const logs: [string, unknown][] = [];
    const s = setup({ opts: { log: (e, d) => logs.push([e, d]) } });
    s.p.setConfig('blur');
    let calls = 0;
    s.p.attach(s.raw.asTrack(), () => { calls++; throw new TypeError('secret device label in message'); });
    await s.flush();
    s.workers[0]?.emit({ type: 'ready' }); // first publish throws -> revert -> publishRaw throws too
    expect(calls).toBeGreaterThan(0);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every(([e, d]) => e === 'vbg.port_failed' && JSON.stringify(d) === '{"error":"TypeError"}')).toBe(true);
    expect(s.reverts).toEqual(['internal']);
    // no logger configured: nothing happens
    const quiet = setup();
    quiet.p.setConfig('blur');
    quiet.p.attach(quiet.raw.asTrack(), () => { throw new Error('x'); });
    await quiet.flush();
    expect(() => { quiet.workers[0]?.emit({ type: 'ready' }); }).not.toThrow();
  });

  it('defaults to a 15 s start budget', async () => {
    const s = setup();
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    s.timers.advance(14_999);
    expect(s.reverts).toEqual([]);
    s.timers.advance(2);
    expect(s.reverts).toEqual(['model']);
  });

  it('holdingVideo: true from camera start until the first frame; false after a failure; false when the old output is still on the sender', async () => {
    const holds: boolean[] = [];
    const s = setup({ opts: { onHolding: (h) => holds.push(h) } });
    s.p.setConfig('blur');
    s.p.attach(s.raw.asTrack(), s.publish);
    await s.flush();
    expect(s.p.holdingVideo).toBe(true);
    s.workers[0]?.emit({ type: 'ready' });
    expect(s.p.holdingVideo).toBe(false);
    s.p.attach(new FakeTrack('video', 'cam2').asTrack(), s.publish); // camera switch: frozen old output stays on the sender
    expect(s.p.holdingVideo).toBe(false);
    await s.flush();
    s.workers[1]?.emit({ type: 'error', code: 'gpu' });
    expect(s.p.holdingVideo).toBe(false);
    expect(holds).toEqual([true, false]);

    const t = setup({ opts: { onHolding: (h) => holds.push(h) } });
    t.p.setConfig('blur');
    t.p.attach(t.raw.asTrack(), t.publish);
    await t.flush();
    t.p.setConfig('off');
    expect(t.p.holdingVideo).toBe(false);
    expect(holds.at(-1)).toBe(false);
  });
});

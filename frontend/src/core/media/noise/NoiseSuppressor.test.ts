import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TransceiverRole } from '../types';
import { FakeAudioContext, FakeStream, FakeTimers, FakeTrack, FakeWorkletNode } from '../testing/fakes';
import { NOISE_NOTICES, NoiseSuppressor, resolveWorkletUrlFromManifest, workletUrlFromManifest, type NoiseSuppressorOptions } from './NoiseSuppressor';

const WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

class TestCtx extends FakeAudioContext {
  private readonly handlers = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void): void {
    let s = this.handlers.get(type);
    if (s === undefined) this.handlers.set(type, (s = new Set()));
    s.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.handlers.get(type)?.delete(fn);
  }
  listenerCount(): number {
    let n = 0;
    for (const s of this.handlers.values()) n += s.size;
    return n;
  }
  setState(state: AudioContextState): void {
    this.state = state;
    for (const fn of [...(this.handlers.get('statechange') ?? [])]) fn();
  }
}

interface Setup {
  ns: NoiseSuppressor;
  ctxs: TestCtx[];
  nodes: FakeWorkletNode[];
  published: { role: TransceiverRole; track: FakeTrack | null }[];
  events: { type: string; payload: Record<string, unknown> }[];
  timers: FakeTimers;
  fetchWasm: ReturnType<typeof vi.fn>;
  unlock: { watchContext: ReturnType<typeof vi.fn>; forget: ReturnType<typeof vi.fn> };
  port: (role: TransceiverRole, track: FakeTrack | null) => void;
  /** Worklet behaviour: answer `wasm` with `ready` (default) or stay silent. */
  worklet: { autoReady: boolean; autoRequest: boolean };
  addModule: { impl: (url: string) => Promise<void> };
  notices(): string[];
  modes(): string[];
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function setup(over: Partial<NoiseSuppressorOptions> & { sampleRate?: number; ctxState?: AudioContextState; leaveSuspended?: boolean } = {}): Setup {
  const ctxs: TestCtx[] = [];
  const nodes: FakeWorkletNode[] = [];
  const published: Setup['published'] = [];
  const events: Setup['events'] = [];
  const timers = new FakeTimers();
  const worklet = { autoReady: true, autoRequest: true };
  const addModule: { impl: (url: string) => Promise<void> } = { impl: () => Promise.resolve() };
  const fetchWasm = vi.fn(() => Promise.resolve(WASM_BYTES.buffer.slice(0)));
  const unlock = { watchContext: vi.fn(), forget: vi.fn() };
  const ns = new NoiseSuppressor({
    bus: { emit: ((type: string, payload: Record<string, unknown>) => void events.push({ type, payload })) as never },
    createContext: () => {
      const c = new TestCtx();
      c.sampleRate = over.sampleRate ?? 48000;
      c.state = over.ctxState ?? 'running';
      c.resumeLeavesSuspended = over.leaveSuspended ?? false;
      c.audioWorklet = {
        addModule: (url: string) => {
          c.modules.push(url);
          return addModule.impl(url);
        },
      };
      ctxs.push(c);
      return c.asContext();
    },
    resolveWorkletUrl: () => Promise.resolve('/assets/workers/core/media/noise/rnnoise.worklet-abc.js'),
    fetchWasm,
    createWorkletNode: () => {
      const node = new FakeWorkletNode();
      const post = node.port.postMessage.bind(node.port);
      node.port.postMessage = (m: unknown): void => {
        post(m);
        if ((m as { type?: string }).type === 'wasm' && worklet.autoReady) queueMicrotask(() => {
          node.port.emit({ type: 'ready' });
        });
      };
      nodes.push(node);
      if (worklet.autoRequest) {
        queueMicrotask(() => {
          node.port.emit({ type: 'request-wasm' });
        });
      }
      return node as unknown as AudioWorkletNode;
    },
    createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
    audioUnlock: unlock,
    timers,
    ...over,
  });
  const port = ns.port((role, track) => {
    published.push({ role, track: track as unknown as FakeTrack | null });
  }) as Setup['port'];
  const payloadCode = (e: { payload: Record<string, unknown> }): string => String(e.payload['code']);
  return {
    ns,
    ctxs,
    nodes,
    published,
    events,
    timers,
    fetchWasm,
    unlock,
    port,
    worklet,
    addModule,
    notices: () => events.filter((e) => e.type === 'media.notice').map(payloadCode),
    modes: () => events.filter((e) => e.type === 'media.effect').map((e) => String(e.payload['value'])),
  };
}

const mic = (): FakeTrack => new FakeTrack('audio', 'mic', 'mic-1');
const sentTypes = (n: FakeWorkletNode | undefined): string[] => (n?.port.sent ?? []).map((m) => (m as { type: string }).type);
const lastPublished = (s: Setup): FakeTrack | null | undefined => s.published.at(-1)?.track;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NoiseSuppressor: enable', () => {
  it('builds mic -> worklet -> destination at 48 kHz, runs the wasm handshake and swaps the mic track (no renegotiation port)', async () => {
    const s = setup();
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    expect(lastPublished(s)).toBe(raw); // raw is live until the processed track is ready
    await s.ns.setEnabled(true);

    expect(s.ctxs).toHaveLength(1);
    expect(s.ctxs[0]?.modules).toEqual(['/assets/workers/core/media/noise/rnnoise.worklet-abc.js']);
    expect(sentTypes(s.nodes[0])).toEqual(['wasm']);
    const sent = s.nodes[0]?.port.sent[0] as { bytes: ArrayBuffer };
    expect(new Uint8Array(sent.bytes)).toEqual(WASM_BYTES);
    expect(s.ns.state).toBe('rnnoise');
    expect(s.modes()).toEqual(['rnnoise']);
    const processed = s.ctxs[0]?.destinations[0]?.stream.tracks[0];
    expect(lastPublished(s)).toBe(processed);
    expect(s.published.map((p) => p.role)).toEqual(['mic', 'mic']);
    expect(raw.applied).toEqual([{ noiseSuppression: false }]); // no native + RNNoise in series
    expect(s.unlock.watchContext).toHaveBeenCalledWith(s.ctxs[0]);
    expect(s.ctxs[0]?.sources[0]?.connections.has(s.nodes[0])).toBe(true);
    expect(s.nodes[0]?.connections.size).toBe(1);
  });

  it('forwards the other roles untouched', () => {
    const s = setup();
    const cam = new FakeTrack('video');
    s.port('cam', cam.asTrack() as never);
    s.port('screen', null);
    expect(s.published.map((p) => [p.role, p.track])).toEqual([['cam', cam], ['screen', null]]);
  });

  it('waits for the mic when enabled before it exists (join parameter default), and ignores `undefined`', async () => {
    const s = setup();
    await s.ns.applyJoinDefault(undefined);
    expect(s.ns.enabled).toBe(false);
    await s.ns.applyJoinDefault(true);
    expect(s.ns.enabled).toBe(true);
    expect(s.ctxs).toHaveLength(0);
    s.port('mic', mic().asTrack() as never);
    await settle();
    expect(s.ns.state).toBe('rnnoise');
    expect(s.ctxs).toHaveLength(1);
    await s.ns.applyJoinDefault(false);
    expect(s.ns.state).toBe('off');
  });

  it('is idempotent: enabling twice keeps one graph', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    await Promise.all([s.ns.setEnabled(true), s.ns.setEnabled(true)]);
    await s.ns.setEnabled(true);
    expect(s.ctxs).toHaveLength(1);
    expect(s.nodes).toHaveLength(1);
  });
});

describe('NoiseSuppressor: disable and lifecycle', () => {
  it('disable republishes the raw track BEFORE closing everything, and releases context, nodes, port and tracks', async () => {
    const s = setup();
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    const ctx = s.ctxs[0] as TestCtx;
    const processed = ctx.destinations[0]?.stream.tracks[0] as FakeTrack;
    await s.ns.setEnabled(false);

    expect(lastPublished(s)).toBe(raw);
    expect(processed.readyState).toBe('ended');
    expect(ctx.closed).toBe(true);
    expect(ctx.listenerCount()).toBe(0);
    expect(sentTypes(s.nodes[0])).toEqual(['wasm', 'destroy']);
    expect(s.nodes[0]?.port.onmessage).toBeNull();
    expect(s.nodes[0]?.disconnected).toBe(true);
    expect(ctx.sources[0]?.disconnected).toBe(true);
    expect(s.unlock.forget).toHaveBeenCalledWith(ctx);
    expect(s.ns.state).toBe('off');
    expect(s.modes()).toEqual(['rnnoise', 'off']);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true }); // native default restored
    expect(raw.readyState).toBe('live'); // the raw track belongs to LocalMedia
    expect(s.timers.pendingCount).toBe(0);
  });

  it('a stopped mic closes the graph and publishes null; a new mic restarts it from the cached wasm', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    s.port('mic', null);
    expect(lastPublished(s)).toBeNull();
    expect(s.ctxs[0]?.closed).toBe(true);
    const raw2 = mic();
    s.port('mic', raw2.asTrack() as never);
    await settle();
    expect(s.ctxs).toHaveLength(2);
    expect(s.ns.state).toBe('rnnoise');
    expect(s.fetchWasm).toHaveBeenCalledTimes(1);
    expect(lastPublished(s)).toBe(s.ctxs[1]?.destinations[0]?.stream.tracks[0]);
  });

  it('device switch with suppression on only re-points the source: same context, same processed track, nothing republished', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    const ctx = s.ctxs[0] as TestCtx;
    const before = s.published.length;
    const raw2 = mic();
    s.port('mic', raw2.asTrack() as never);
    expect(s.published).toHaveLength(before);
    expect(s.ctxs).toHaveLength(1);
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[0]?.disconnected).toBe(true);
    expect(ctx.sources[1]?.connections.has(s.nodes[0])).toBe(true);
    expect(raw2.applied).toEqual([{ noiseSuppression: false }]);
  });

  it('a device switch while the graph is still starting feeds the new track into it', async () => {
    const s = setup();
    s.worklet.autoReady = false;
    const first = mic();
    s.port('mic', first.asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    const raw2 = mic();
    s.port('mic', raw2.asTrack() as never);
    expect(lastPublished(s)).toBe(raw2);
    expect(s.ctxs[0]?.sources).toHaveLength(2);
    s.nodes[0]?.port.emit({ type: 'ready' });
    await p;
    expect(s.ns.state).toBe('rnnoise');
  });

  it('destroy() releases everything, puts the raw track back, is idempotent and disables later calls', async () => {
    const s = setup();
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    const ctx = s.ctxs[0] as TestCtx;
    s.ns.destroy();
    s.ns.destroy();
    expect(lastPublished(s)).toBe(raw);
    expect(ctx.closed).toBe(true);
    expect(ctx.listenerCount()).toBe(0);
    expect(sentTypes(s.nodes[0])).toEqual(['wasm', 'destroy']);
    expect(s.ns.destroyed).toBe(true);
    await s.ns.setEnabled(true);
    expect(s.ctxs).toHaveLength(1);
    const n = s.published.length;
    s.port('mic', raw.asTrack() as never); // late event from LocalMedia: passes through
    expect(s.published).toHaveLength(n); // downstream was released: nothing is sent to a dead mesh
  });

  it('destroy() during init cancels it without a notice, a fallback or a leaked context', async () => {
    const s = setup();
    s.worklet.autoReady = false;
    s.port('mic', mic().asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    s.ns.destroy();
    await p;
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.notices()).toEqual([]);
    expect(s.timers.pendingCount).toBe(0);
  });
});

describe('NoiseSuppressor: concurrency', () => {
  it('disable during init cancels it: no fallback notice, no processed track, context closed', async () => {
    const s = setup();
    s.worklet.autoReady = false;
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    const on = s.ns.setEnabled(true);
    await settle();
    const off = s.ns.setEnabled(false);
    await Promise.all([on, off]);
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.notices()).toEqual([]);
    expect(s.ns.state).toBe('off');
    expect(lastPublished(s)).toBe(raw);
    expect(s.timers.pendingCount).toBe(0);
  });

  it('on/off/on in a row ends with exactly one live graph', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    const calls = [s.ns.setEnabled(true), s.ns.setEnabled(false), s.ns.setEnabled(true)];
    await Promise.all(calls);
    expect(s.ns.state).toBe('rnnoise');
    expect(s.ctxs.filter((c) => !c.closed)).toHaveLength(1);
    expect(s.timers.pendingCount).toBe(0);
  });
});

describe('NoiseSuppressor: fallbacks to the native suppression', () => {
  it('a context that cannot run at 48 kHz (iOS) falls back at once and closes it', async () => {
    const s = setup({ sampleRate: 44100 });
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.ns.state).toBe('native');
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.nodes).toHaveLength(0);
    expect(s.notices()).toEqual(['media.noise_unsupported']);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true });
    expect(lastPublished(s)).toBe(raw);
    expect(s.modes()).toEqual(['native']);
    expect(s.fetchWasm).toHaveBeenCalledTimes(0);
  });

  it('does not retry on every device switch, retries on an explicit toggle, and turns off cleanly', async () => {
    const s = setup({ sampleRate: 44100 });
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    s.port('mic', mic().asTrack() as never);
    await settle();
    expect(s.ctxs).toHaveLength(1);
    await s.ns.setEnabled(true);
    expect(s.ctxs).toHaveLength(2);
    expect(s.notices()).toHaveLength(2);
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(false);
    expect(s.ns.state).toBe('off');
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true });
  });

  it('no AudioContext available, or no audioWorklet on it, is "unsupported"', async () => {
    const a = setup({
      createContext: () => {
        throw new Error('no AudioContext');
      },
    });
    a.port('mic', mic().asTrack() as never);
    await a.ns.setEnabled(true);
    expect(a.ns.state).toBe('native');
    expect(a.notices()).toEqual(['media.noise_unsupported']);

    const b = setup();
    const createContext = vi.fn(() => {
      const c = new TestCtx();
      c.audioWorklet = undefined; // old WebKit
      b.ctxs.push(c);
      return c.asContext();
    });
    const b2 = setup({ createContext });
    b2.port('mic', mic().asTrack() as never);
    await b2.ns.setEnabled(true);
    expect(b2.notices()).toEqual(['media.noise_unsupported']);
    expect(b.ctxs[0]?.closed).toBe(true);
  });

  it('a worklet module that fails to load gives a toast notice and the native filter', async () => {
    const s = setup();
    s.addModule.impl = () => Promise.reject(new DOMException('blocked by CSP', 'AbortError'));
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
    expect(s.events.find((e) => e.type === 'media.notice')?.payload).toMatchObject({ level: 'warn', source: 'audio' });
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.nodes).toHaveLength(0);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true });
    expect(lastPublished(s)).toBe(raw);
  });

  it('a failure to resolve the worklet URL is a load failure', async () => {
    const s = setup({ resolveWorkletUrl: () => Promise.reject(new Error('no manifest')) });
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });

  it('a missing or non-wasm rnnoise.wasm (a SPA answers 200 with HTML) is a load failure and is retried next time', async () => {
    const s = setup({ fetchWasm: vi.fn(() => Promise.resolve(new TextEncoder().encode('<!doctype html>').buffer)) });
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
    expect(s.nodes[0]?.port.onmessage).toBeNull();
    const r = setup({ fetchWasm: vi.fn(() => Promise.reject(new Error('404'))) });
    r.port('mic', mic().asTrack() as never);
    await r.ns.setEnabled(true);
    expect(r.notices()).toEqual(['media.noise_load_failed']);
  });

  it('the default wasm download checks the HTTP status', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 404 })));
    const s = setup();
    const ns = new NoiseSuppressor({
      bus: { emit: ((type: string, payload: Record<string, unknown>) => void s.events.push({ type, payload })) as never },
      createContext: () => {
        const c = new TestCtx();
        s.ctxs.push(c);
        return c.asContext();
      },
      resolveWorkletUrl: () => Promise.resolve('/w.js'),
      createWorkletNode: () => {
        const node = new FakeWorkletNode();
        queueMicrotask(() => {
          node.port.emit({ type: 'request-wasm' });
        });
        s.nodes.push(node);
        return node as unknown as AudioWorkletNode;
      },
      createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
      timers: s.timers,
    });
    ns.port(() => undefined)('mic', mic().asTrack());
    await ns.setEnabled(true);
    expect(ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
    expect(s.ctxs[0]?.closed).toBe(true);
  });

  it('times out after exactly 10 s (injected clock) and falls back', async () => {
    const s = setup();
    s.worklet.autoReady = false; // the worklet never answers `ready`
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    s.timers.advance(9_999);
    await settle();
    expect(s.ns.state).toBe('off');
    expect(s.notices()).toEqual([]);
    s.timers.advance(1);
    await p;
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(sentTypes(s.nodes[0])).toEqual(['wasm', 'destroy']);
    expect(lastPublished(s)).toBe(raw);
    expect(s.timers.pendingCount).toBe(0);
  });

  it('times out while the worklet module is still loading', async () => {
    const s = setup();
    s.addModule.impl = () => new Promise<void>(() => undefined);
    s.port('mic', mic().asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    s.timers.advance(10_000);
    await p;
    expect(s.ns.state).toBe('native');
    expect(s.nodes).toHaveLength(0);
    expect(s.ctxs[0]?.closed).toBe(true);
  });

  it('the init timer is cleared on success', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.timers.pendingCount).toBe(0);
    s.timers.advance(60_000);
    expect(s.ns.state).toBe('rnnoise');
  });

  it('an `error` from the worklet during init falls back', async () => {
    const s = setup();
    s.worklet.autoReady = false;
    s.port('mic', mic().asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    s.nodes[0]?.port.emit({ type: 'error', reason: 'bad wasm' });
    await p;
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });

  it('a runtime processor error after start republishes the raw track and falls back', async () => {
    const s = setup();
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    (s.nodes[0] as unknown as { onprocessorerror: (() => void) | null }).onprocessorerror?.();
    await settle();
    expect(s.ns.state).toBe('native');
    expect(lastPublished(s)).toBe(raw);
    expect(s.ctxs[0]?.closed).toBe(true);
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });

  it('a late `error` message after a successful start also falls back, and unknown messages are ignored', async () => {
    const s = setup();
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    s.nodes[0]?.port.emit({ nonsense: true });
    s.nodes[0]?.port.emit(null);
    await settle();
    expect(s.ns.state).toBe('rnnoise');
    s.nodes[0]?.port.emit({ type: 'error', reason: 'oops' });
    await settle();
    expect(s.ns.state).toBe('native');
  });
});

describe('NoiseSuppressor: suspended context (autoplay policy)', () => {
  it('keeps the raw track while the context is suspended, switches on resume and back on interruption', async () => {
    const s = setup({ ctxState: 'suspended', leaveSuspended: true });
    const raw = mic();
    s.port('mic', raw.asTrack() as never);
    await s.ns.setEnabled(true);
    const ctx = s.ctxs[0] as TestCtx;
    expect(s.ns.state).toBe('rnnoise');
    expect(lastPublished(s)).toBe(raw); // a suspended context would send silence
    expect(s.notices()).toEqual(['media.noise_suspended']);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true }); // raw is on the wire: native filter on
    expect(ctx.resumeCalls).toBeGreaterThan(0);
    expect(s.unlock.watchContext).toHaveBeenCalledWith(ctx);

    const processed = ctx.destinations[0]?.stream.tracks[0];
    ctx.setState('running');
    expect(lastPublished(s)).toBe(processed);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: false });
    ctx.setState('suspended'); // e.g. a phone call on iOS
    expect(lastPublished(s)).toBe(raw);
    expect(raw.applied.at(-1)).toEqual({ noiseSuppression: true });
    ctx.setState('suspended');
    expect(s.notices()).toEqual(['media.noise_suspended']); // once per graph
    ctx.setState('running');
    expect(lastPublished(s)).toBe(processed);
    await s.ns.setEnabled(false);
    expect(ctx.listenerCount()).toBe(0);
  });
});

describe('resolveWorkletUrlFromManifest', () => {
  const KEY = 'core/media/noise/rnnoise.worklet';
  const real = (js: string): unknown => ({ version: 1, entries: { app: { js: '/assets/app-1.js' }, [KEY]: { js } } });

  it('reads `entries[<name>].js` of the real manifest shape, caches it and retries after a failure', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    f.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(resolveWorkletUrlFromManifest()).rejects.toThrow();
    f.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(real('/assets/workers/core/media/noise/rnnoise.worklet-1.js')) });
    await expect(resolveWorkletUrlFromManifest()).resolves.toBe('/assets/workers/core/media/noise/rnnoise.worklet-1.js');
    await expect(resolveWorkletUrlFromManifest()).resolves.toBe('/assets/workers/core/media/noise/rnnoise.worklet-1.js');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['flat manifest (no `entries`)', { [KEY]: { js: '/a.js' } }],
    ['other version', { version: 2, entries: { [KEY]: { js: '/a.js' } } }],
    ['no version', { entries: { [KEY]: { js: '/a.js' } } }],
    ['entry missing', { version: 1, entries: {} }],
    ['protocol-relative URL', real('//evil.example/x.js')],
    ['absolute URL', real('https://evil.example/x.js')],
    ['relative URL', real('assets/x.js')],
    ['not an object', null],
    ['entries is an array', { version: 1, entries: [] }],
  ])('rejects %s', (_name, json) => {
    expect(() => workletUrlFromManifest(json)).toThrow();
  });

  it('a bad manifest becomes a fallback with a notice, not a crash', async () => {
    const s = setup({ resolveWorkletUrl: () => Promise.resolve().then(() => workletUrlFromManifest({ [KEY]: { js: '/a.js' } })) });
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });

  it('a wasm larger than the cap is refused', async () => {
    const s = setup({ fetchWasm: () => Promise.resolve(new Uint8Array(8 * 1024 * 1024 + 8).fill(0).map((_, i) => (i < 4 ? [0, 0x61, 0x73, 0x6d][i] ?? 0 : 0)).buffer) });
    s.port('mic', mic().asTrack() as never);
    await s.ns.setEnabled(true);
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });
});

describe('notices', () => {
  it('every notice code has its English text in the toasts namespace', () => {
    const toasts = JSON.parse(readFileSync(path.resolve(process.cwd(), 'public/lang/en/toasts.json'), 'utf8')) as Record<string, string>;
    for (const [code, n] of Object.entries(NOISE_NOTICES)) expect(toasts[`notice.${code}`], code).toBe(n.message);
  });
});

describe('NoiseSuppressor: errors while starting', () => {
  it('a processor error before `ready` falls back once, without waiting for the timeout and without a second notice', async () => {
    const s = setup();
    s.worklet.autoReady = false;
    s.port('mic', mic().asTrack() as never);
    const p = s.ns.setEnabled(true);
    await settle();
    (s.nodes[0] as unknown as { onprocessorerror: (() => void) | null }).onprocessorerror?.();
    await p;
    expect(s.ns.state).toBe('native');
    expect(s.notices()).toEqual(['media.noise_load_failed']);
    expect(s.timers.pendingCount).toBe(0);
    s.timers.advance(20_000);
    await settle();
    expect(s.notices()).toEqual(['media.noise_load_failed']);
  });
});

describe('default wasm download and its size cap', () => {
  const CAP = 8 * 1024 * 1024;

  async function runWith(response: unknown): Promise<{ state: string; notices: string[] }> {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response)));
    const s = setup();
    const ns = new NoiseSuppressor({
      bus: { emit: ((type: string, payload: Record<string, unknown>) => void s.events.push({ type, payload })) as never },
      createContext: () => {
        const c = new TestCtx();
        s.ctxs.push(c);
        return c.asContext();
      },
      resolveWorkletUrl: () => Promise.resolve('/w.js'),
      createWorkletNode: () => {
        const node = new FakeWorkletNode();
        const post = node.port.postMessage.bind(node.port);
        node.port.postMessage = (m: unknown): void => {
          post(m);
          if ((m as { type?: string }).type === 'wasm') {
            queueMicrotask(() => {
              node.port.emit({ type: 'ready' });
            });
          }
        };
        queueMicrotask(() => {
          node.port.emit({ type: 'request-wasm' });
        });
        return node as unknown as AudioWorkletNode;
      },
      createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
      timers: s.timers,
    });
    ns.port(() => undefined)('mic', mic().asTrack());
    await ns.setEnabled(true);
    return { state: ns.state, notices: s.notices() };
  }

  function streamOf(chunks: Uint8Array[]) {
    const reader = {
      i: 0,
      cancelled: false,
      read: vi.fn(() => Promise.resolve(reader.i < chunks.length ? { done: false as const, value: chunks[reader.i++] as Uint8Array } : { done: true as const, value: undefined })),
      cancel: vi.fn(() => {
        reader.cancelled = true;
        return Promise.resolve();
      }),
    };
    return { reader, body: { getReader: vi.fn(() => reader), cancel: vi.fn(() => Promise.resolve()) } };
  }

  it('a declared content-length over the cap is refused without reading the body', async () => {
    const st = streamOf([new Uint8Array(4)]);
    const r = await runWith({ ok: true, headers: new Headers({ 'content-length': String(CAP + 1) }), body: st.body });
    expect(r).toEqual({ state: 'native', notices: ['media.noise_load_failed'] });
    expect(st.body.getReader).not.toHaveBeenCalled();
    expect(st.body.cancel).toHaveBeenCalled();
  });

  it('a stream without content-length that exceeds the cap is cancelled mid-download', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const st = streamOf(Array.from({ length: 20 }, () => chunk));
    const r = await runWith({ ok: true, headers: new Headers(), body: st.body });
    expect(r).toEqual({ state: 'native', notices: ['media.noise_load_failed'] });
    expect(st.reader.cancel).toHaveBeenCalledTimes(1);
    expect(st.reader.read.mock.calls.length).toBeLessThanOrEqual(9); // 8 MiB cap + the chunk that crossed it
  });

  it('a streamed module under the cap is assembled and used', async () => {
    const st = streamOf([Uint8Array.of(0x00, 0x61), Uint8Array.of(0x73, 0x6d, 1, 0, 0, 0)]);
    const r = await runWith({ ok: true, headers: new Headers(), body: st.body });
    expect(r).toEqual({ state: 'rnnoise', notices: [] });
  });

  it('without a readable body it falls back to arrayBuffer() and the post-check applies', async () => {
    const r = await runWith({ ok: true, headers: new Headers(), body: null, arrayBuffer: () => Promise.resolve(new ArrayBuffer(CAP + 8)) });
    expect(r.state).toBe('native');
  });
});

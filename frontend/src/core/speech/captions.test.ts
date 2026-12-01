import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type CoreEvents, type EventBus } from '../events/EventBus';
import { SignalingRequestError } from '../signaling/ack';
import { FakeClock } from '../webrtc/testing/FakePeerConnection';
import {
  CaptionsController,
  DEDUPE_MEMORY,
  INTERIM_INTERVAL_MS,
  RECEIVE_RATE_MAX,
  RECEIVE_WINDOW_MS,
  chunkSpeech,
  speechBodyOf,
  type CaptionsEnv,
  type CaptionsView,
} from './captions';
import { SpeechEngine, type SpeechEngineError, type SpeechResult, type SpeechSource, type SpeechSubscriptionOptions } from './SpeechEngine';
import { FakeRecognizer, FakeRecognizerCtor } from './testing';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const CARA = '0190a5c2-7e00-7000-8000-00000000f003';
const GONE = '0190a5c2-7e00-7000-8000-00000000f0ff';

class FakeMux {
  open = new Set<string>();
  failing = new Set<string>();
  sent: { peerId: string; msg: Record<string, unknown> }[] = [];
  private handlers = new Set<(peerId: string, msg: never) => void>();
  on = ((_t: 'speech', fn: (peerId: string, msg: never) => void) => {
    this.handlers.add(fn);
    return () => void this.handlers.delete(fn);
  }) as never;
  /** Peers whose collab channel has been down for the mux's grace (3 s): the relay's cue. */
  fallback = new Set<string>();
  fallbackActive = (peerId: string): boolean => this.fallback.has(peerId);
  /** Like the real mux, a peer whose channel is not open rejects. */
  send = ((peerId: string, msg: Record<string, unknown>) => {
    if (this.failing.has(peerId) || !this.open.has(peerId)) return Promise.reject(new Error('closed'));
    this.sent.push({ peerId, msg });
    return Promise.resolve();
  }) as never;
  get listeners(): number {
    return this.handlers.size;
  }
  deliver(peerId: string, msg: Record<string, unknown>): void {
    for (const h of [...this.handlers]) h(peerId, { t: 'speech', ...msg } as never);
  }
}

/** The server-transcription source: records who subscribed, and lets a test play what the engine would deliver. */
class FakeWhisper implements SpeechSource {
  supported = true;
  subs: { options: SpeechSubscriptionOptions; active: boolean; langs: string[]; flushed: boolean }[] = [];
  subscribe(options: SpeechSubscriptionOptions): ReturnType<SpeechSource['subscribe']> {
    const entry = { options, active: true, langs: [options.lang], flushed: false };
    this.subs.push(entry);
    return {
      get active() {
        return entry.active;
      },
      setLanguage: (lang) => {
        entry.langs.push(lang);
      },
      release: (releaseOptions) => {
        entry.active = false;
        entry.flushed = releaseOptions?.flush === true;
      },
    };
  }
  /** The answer of a segment that a flush closed, delivered to a released subscription like the real engine does. */
  sayDrained(text: string, lang = 'it-IT'): void {
    const result: SpeechResult = { text, final: true, confidence: null, lang };
    for (const s of this.subs) if (!s.active && s.flushed) s.options.onResult(result);
  }
  get live(): typeof this.subs {
    return this.subs.filter((s) => s.active);
  }
  say(text: string, lang = 'it-IT'): void {
    const result: SpeechResult = { text, final: true, confidence: null, lang };
    for (const s of this.live) s.options.onResult(result);
  }
  fail(error: SpeechEngineError): void {
    for (const s of this.live) s.options.onError?.(error);
  }
}

interface Rig {
  bus: EventBus;
  whisper: FakeWhisper;
  clock: FakeClock;
  mux: FakeMux;
  engine: SpeechEngine;
  controller: CaptionsController;
  env: { self: string | null; peers: string[]; presenter: boolean; micWanted: boolean; micOnAir: boolean; whisperEnabled: boolean; sealed: boolean };
  views: CaptionsView[];
  view(): CaptionsView;
  request: ReturnType<typeof vi.fn<(type: string, payload: unknown) => Promise<unknown>>>;
  send: ReturnType<typeof vi.fn<(type: string, payload: unknown, options?: unknown) => boolean>>;
  lines: { peerId: string; speech: { text: string; final: boolean; lang?: string; at: number } }[];
  notices: CoreEvents['media.notice'][];
  emit(type: string, payload: unknown, senderId?: string): void;
  rec(): FakeRecognizer;
  sentOf(type: string): unknown[];
}

let seq = 0;
function rig(options: { supported?: boolean; whisper?: boolean; whisperSupported?: boolean; whisperEnabled?: boolean; sealed?: boolean } = {}): Rig {
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  const clock = new FakeClock();
  const mux = new FakeMux();
  const engine = new SpeechEngine({ recognizer: options.supported === false ? null : FakeRecognizerCtor, clock });
  const whisper = new FakeWhisper();
  whisper.supported = options.whisperSupported ?? true;
  const env = { self: SELF as string | null, peers: [BOB, CARA], presenter: false, micWanted: true, micOnAir: true, whisperEnabled: options.whisperEnabled ?? true, sealed: options.sealed ?? false };
  const views: CaptionsView[] = [];
  const request = vi.fn<(type: string, payload: unknown) => Promise<unknown>>(() => Promise.resolve({ kind: 'ack', result: undefined }));
  const send = vi.fn<(type: string, payload: unknown, options?: unknown) => boolean>(() => true);
  const lines: Rig['lines'] = [];
  const notices: Rig['notices'] = [];
  bus.on('dc.speech', (p) => lines.push(p));
  bus.on('media.notice', (n) => notices.push(n));
  const cenv: CaptionsEnv = {
    selfId: () => env.self,
    peers: () => env.peers,
    isPresenter: () => env.presenter,
    micWanted: () => env.micWanted,
    micOnAir: () => env.micOnAir,
    whisperEnabled: () => env.whisperEnabled,
    sealed: () => env.sealed,
  };
  const controller = new CaptionsController({
    bus,
    mux: mux as never,
    client: { request, send } as never,
    env: cenv,
    sink: (v) => views.push(v),
    engine,
    ...(options.whisper === true ? { whisper } : {}),
    clock,
  });
  const view = (): CaptionsView => {
    const v = views[views.length - 1];
    if (v === undefined) throw new Error('nothing published yet');
    return v;
  };
  return {
    bus,
    whisper,
    clock,
    mux,
    engine,
    controller,
    env,
    views,
    view,
    request,
    send,
    lines,
    notices,
    emit: (type, payload, senderId) => {
      bus.emit(type as never, { id: `0190a5c2-7e00-7000-8000-${String(++seq).padStart(12, '0')}`, type, payload, timestamp: 1, ...(senderId ? { senderId } : {}) } as never);
    },
    rec: () => {
      const r = FakeRecognizer.instances[0];
      if (r === undefined) throw new Error('the recogniser was never created');
      return r;
    },
    sentOf: (type) => send.mock.calls.filter((c) => c[0] === type).map((c) => c[1]),
  };
}

const joined = (roomId = 'room-1', captions?: { active: boolean; language: string; engine: string; requestedBy: string }) => ({ roomId, ...(captions ? { captions } : {}) });
const asked = (lang = 'it-IT', engine = 'webspeech') => ({ language: lang, engine });

beforeEach(() => {
  FakeRecognizer.reset();
  seq = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('capture and transport', () => {
  it('captures only after startLocal; the text goes to the peers whose channel is open, as `speech`, with the language and the clock', () => {
    const t = rig();
    t.mux.open.add(BOB).add(CARA);
    expect(FakeRecognizer.instances).toHaveLength(0); // nothing listens before anybody asks
    expect(t.controller.startLocal('it-IT')).toEqual({ ok: true });
    expect(t.rec().langs).toEqual(['it-IT']);
    expect(t.view()).toMatchObject({ capture: 'listening', captureLang: 'it-IT' });
    t.rec().result([['buongiorno a tutti', true]]);
    expect(t.mux.sent.map((s) => s.peerId)).toEqual([BOB, CARA]);
    expect(t.mux.sent[0]?.msg).toEqual({ t: 'speech', text: 'buongiorno a tutti', final: true, lang: 'it-IT', at: 1_000_000 });
    expect(t.sentOf('caption.relay')).toEqual([]); // every channel is open: no signaling copy
    // the speaker sees their own words: as self, from the channel-less path
    expect(t.lines).toEqual([{ peerId: SELF, speech: { text: 'buongiorno a tutti', final: true, lang: 'it-IT', at: 1_000_000 } }]);
  });

  it('interim results are spaced on the clock (the latest one wins), a final result goes at once and drops the pending interim', () => {
    const t = rig();
    t.mux.open.add(BOB);
    t.env.peers = [BOB];
    t.controller.startLocal('en-US');
    t.rec().result([['he', false]]);
    t.rec().result([['hel', false]]);
    t.rec().result([['hello', false]]);
    expect(t.mux.sent.map((s) => s.msg['text'])).toEqual(['he']); // the first goes now
    // all three are shown locally at once
    expect(t.lines.map((l) => l.speech.text)).toEqual(['he', 'hel', 'hello']);
    t.clock.advance(INTERIM_INTERVAL_MS - 1);
    expect(t.mux.sent).toHaveLength(1);
    t.clock.advance(1);
    expect(t.mux.sent.map((s) => s.msg['text'])).toEqual(['he', 'hello']);
    // a pending interim is replaced by the final of the same utterance
    t.rec().result([['hello w', false]]);
    t.rec().result([['hello world', true]]);
    t.clock.advance(10 * INTERIM_INTERVAL_MS);
    expect(t.mux.sent.map((s) => [s.msg['text'], s.msg['final']])).toEqual([['he', false], ['hello', false], ['hello world', true]]);
    expect(t.clock.pending).toBe(0);
  });

  it('the text is normalised and cut: control characters go, an utterance over 1000 code points becomes several final messages', () => {
    const t = rig();
    t.mux.open.add(BOB);
    t.env.peers = [BOB];
    t.controller.startLocal('en-US');
    t.rec().result([['he\u0007llo​ there', true]]);
    expect(t.mux.sent[0]?.msg['text']).toBe('hello there');
    const long = 'é'.repeat(2_500);
    t.rec().result([[long, true]]);
    const texts = t.mux.sent.slice(1).map((s) => s.msg['text'] as string);
    expect(texts.map((x) => Array.from(x).length)).toEqual([1000, 1000, 500]);
    expect(texts.every((x) => (s => s === s.normalize('NFC'))(x))).toBe(true);
    expect(chunkSpeech('a'.repeat(1001)).map((c) => c.length)).toEqual([1000, 1]);
    // an interim over the limit keeps its tail
    t.rec().result([['x'.repeat(1_500), false]]);
    t.clock.advance(INTERIM_INTERVAL_MS); // (a final result was just sent: the interim waits for its slot)
    expect(Array.from(t.mux.sent.at(-1)?.msg['text'] as string)).toHaveLength(1000);
  });

  it('a peer whose collab channel has been down for the mux grace (fallbackActive) is served by ONE caption.relay broadcast, carrying the same body', () => {
    const t = rig();
    t.mux.open.add(BOB);
    t.mux.fallback.add(CARA); // CARA's channel has been down for 3 s: the relay, at once, without trying the channel
    t.controller.startLocal('de-DE');
    t.rec().result([['guten tag', true]]);
    expect(t.mux.sent.map((s) => s.peerId)).toEqual([BOB]);
    expect(t.sentOf('caption.relay')).toEqual([{ body: { text: 'guten tag', final: true, lang: 'de-DE', at: 1_000_000 } }]);
    // everybody in fallback: still one relay, not one per peer, and no DataChannel attempt
    t.mux.open.clear();
    t.mux.fallback.add(BOB);
    t.rec().result([['noch einmal', true]]);
    expect(t.sentOf('caption.relay')).toHaveLength(2);
    expect(t.mux.sent).toHaveLength(1);
    // and nothing is sent without peers
    t.env.peers = [];
    t.rec().result([['allein', true]]);
    expect(t.sentOf('caption.relay')).toHaveLength(2);
  });

  it('a channel that is down for LESS than the grace is not a reason for the relay by itself; the failed send is', async () => {
    const t = rig();
    t.mux.open.add(BOB); // CARA: not open yet, the mux has not declared the fallback
    t.controller.startLocal('de-DE');
    t.rec().result([['guten tag', true]]);
    expect(t.sentOf('caption.relay')).toHaveLength(0); // nothing decided synchronously from "not open"
    await Promise.resolve();
    await Promise.resolve();
    expect(t.sentOf('caption.relay')).toHaveLength(1); // the send to CARA was refused: one relay for the message
  });

  it('a channel that fails while sending falls back to one relay for that message', async () => {
    const t = rig();
    t.mux.open.add(BOB).add(CARA);
    t.mux.failing.add(BOB).add(CARA);
    t.controller.startLocal('en-US');
    t.rec().result([['hi', true]]);
    await Promise.resolve();
    await Promise.resolve();
    expect(t.sentOf('caption.relay')).toHaveLength(1);
  });

  it('refuses to start with the microphone off unless confirmed, and listens only while the microphone is on the air', () => {
    const t = rig();
    t.env.micWanted = false;
    t.env.micOnAir = false;
    expect(t.controller.startLocal('en-US')).toEqual({ ok: false, code: 'mic_off' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    expect(t.controller.startLocal('en-US', { micOffConfirmed: true })).toEqual({ ok: true });
    // confirmed, but nobody is transcribed while the microphone is off: no recogniser at all
    expect(t.view().capture).toBe('paused');
    expect(FakeRecognizer.instances).toHaveLength(0);
    t.env.micOnAir = true;
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true, wanted: true });
    expect(t.view().capture).toBe('listening');
    expect(t.rec().running).toBe(true);
    // muted (or push-to-talk released): the recogniser is aborted, not merely ignored
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: false, wanted: true });
    expect(t.view().capture).toBe('paused');
    expect(t.rec().running).toBe(false);
    expect(t.rec().abortCalls).toBe(1);
    t.bus.emit('media.local', { role: 'cam', stream: null, enabled: true });
    expect(t.view().capture).toBe('paused');
  });

  it('a browser without SpeechRecognition cannot capture; the request to the room is still possible', async () => {
    const t = rig({ supported: false });
    expect(t.controller.supported).toBe(false);
    expect(t.controller.startLocal('en-US')).toEqual({ ok: false, code: 'unsupported' });
    t.env.presenter = true;
    t.env.micWanted = false; // not asked about the microphone: this browser does not capture the presenter
    await expect(t.controller.requestStart('en-US')).resolves.toEqual({ ok: true });
    expect(t.view()).toMatchObject({ running: true, capture: 'off' });
    t.emit('caption.request_start', asked(), BOB);
    expect(t.controller.accept()).toEqual({ ok: false, code: 'unsupported' });
  });

  it('setLanguage changes the language of the running capture', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    expect(t.controller.setLanguage('fr-FR')).toEqual({ ok: true });
    expect(t.rec().langs).toEqual(['en-US', 'fr-FR']);
    expect(t.view().captureLang).toBe('fr-FR');
    expect(t.controller.setLanguage('not a tag')).toEqual({ ok: false, code: 'invalid_language' });
    t.controller.stopLocal();
    expect(t.controller.setLanguage('it-IT')).toEqual({ ok: false, code: 'no_request' });
  });

  it('setLanguage also works while the capture is paused (microphone off or push-to-talk not pressed): it is kept and used when the microphone comes back', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    t.env.micOnAir = false;
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: false, wanted: true });
    expect(t.view().capture).toBe('paused');
    expect(t.controller.setLanguage('fr-FR')).toEqual({ ok: true });
    expect(t.view()).toMatchObject({ capture: 'paused', captureLang: 'fr-FR' });
    expect(t.controller.setLanguage('not a tag')).toEqual({ ok: false, code: 'invalid_language' });
    t.env.micOnAir = true;
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true, wanted: true });
    expect(t.view()).toMatchObject({ capture: 'listening', captureLang: 'fr-FR' });
    expect(t.rec().langs.at(-1)).toBe('fr-FR');
  });

  describe('the last sentence is not lost when the utterance ends without a final result', () => {
    const mute = (t: Rig): void => {
      t.env.micOnAir = false;
      t.bus.emit('media.local', { role: 'mic', stream: null, enabled: false, wanted: true });
    };
    const spoken = (t: Rig): unknown[] => t.mux.sent.map((s) => s.msg);

    it('muting (or releasing push-to-talk) promotes the last interim text to a final line, shown and sent', () => {
      const t = rig();
      t.mux.open.add(BOB).add(CARA);
      t.controller.startLocal('en-US');
      t.rec().result([['see you tomo', false]]);
      t.lines.length = 0;
      t.mux.sent.length = 0;
      mute(t);
      expect(t.lines).toEqual([{ peerId: SELF, speech: { text: 'see you tomo', final: true, lang: 'en-US', at: 1_000_000 } }]);
      expect(spoken(t)).toEqual([
        { t: 'speech', text: 'see you tomo', final: true, lang: 'en-US', at: 1_000_000 },
        { t: 'speech', text: 'see you tomo', final: true, lang: 'en-US', at: 1_000_000 },
      ]);
      expect(t.view().capture).toBe('paused');
    });

    it('an interim that was still waiting for the throttle is the one promoted, and nothing more is sent later', () => {
      const t = rig();
      t.mux.open.add(BOB).add(CARA);
      t.controller.startLocal('en-US');
      t.rec().result([['see', false]]); // goes at once
      t.clock.advance(100);
      t.rec().result([['see you tomorrow', false]]); // inside the interval: pending
      t.mux.sent.length = 0;
      mute(t);
      expect(spoken(t)).toMatchObject([{ text: 'see you tomorrow', final: true }, { text: 'see you tomorrow', final: true }]);
      t.mux.sent.length = 0;
      t.clock.advance(5_000);
      expect(t.mux.sent).toEqual([]);
    });

    it('with the channel down the promoted final goes through the signaling relay like any other line', () => {
      const t = rig();
      t.mux.fallback.add(BOB).add(CARA);
      t.controller.startLocal('en-US');
      t.rec().result([['half a thought', false]]);
      t.send.mockClear();
      mute(t);
      expect(t.sentOf('caption.relay')).toEqual([{ body: { text: 'half a thought', final: true, lang: 'en-US', at: 1_000_000 } }]);
    });

    it('stopping the captions does the same; a final result already delivered leaves nothing to promote', () => {
      const t = rig();
      t.mux.open.add(BOB).add(CARA);
      t.controller.startLocal('en-US');
      t.rec().result([['one thing', true]]);
      t.mux.sent.length = 0;
      t.lines.length = 0;
      mute(t);
      expect(t.mux.sent).toEqual([]); // the interim of the utterance had been replaced by its final
      expect(t.lines).toEqual([]);
      t.env.micOnAir = true;
      t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true, wanted: true });
      t.rec().result([['and another th', false]]);
      t.mux.sent.length = 0;
      t.controller.stopLocal();
      expect(spoken(t)).toMatchObject([{ text: 'and another th', final: true }, { text: 'and another th', final: true }]);
      expect(t.view().capture).toBe('off');
    });

    it('an utterance is promoted once: a second mute without new speech sends nothing', () => {
      const t = rig();
      t.mux.open.add(BOB);
      t.controller.startLocal('en-US');
      t.rec().result([['once', false]]);
      mute(t);
      t.env.micOnAir = true;
      t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true, wanted: true });
      t.mux.sent.length = 0;
      mute(t);
      expect(t.mux.sent).toEqual([]);
    });

    it('disposing (leaving the room) sends nothing: the visit is over', () => {
      const t = rig();
      t.mux.open.add(BOB);
      t.controller.startLocal('en-US');
      t.rec().result([['bye', false]]);
      t.mux.sent.length = 0;
      t.send.mockClear();
      t.controller.dispose();
      expect(t.mux.sent).toEqual([]);
      expect(t.send).not.toHaveBeenCalled();
    });
  });

  it('the captions share the engine with another consumer, and the captions language wins', () => {
    const t = rig();
    const heard: string[] = [];
    t.engine.subscribe({ consumer: 'commands', lang: 'de-DE', onResult: (r) => heard.push(r.lang) });
    t.controller.startLocal('it-IT');
    expect(FakeRecognizer.instances).toHaveLength(1);
    expect(t.rec().langs).toEqual(['de-DE', 'it-IT']);
    t.rec().result([['ciao', true]]);
    expect(heard).toEqual(['it-IT']);
    t.controller.stopLocal();
    expect(t.rec().langs).toEqual(['de-DE', 'it-IT', 'de-DE']);
  });

  it('a permission refusal stops the capture for good: a state and one notice, no restart', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    t.rec().error('not-allowed');
    expect(t.view().capture).toBe('denied');
    expect(t.notices).toEqual([expect.objectContaining({ level: 'error', code: 'captions.denied' })]);
    t.clock.advance(120_000);
    expect(t.rec().startCalls).toBe(1);
    // the mic coming back does not resurrect a denied capture
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true });
    expect(t.view().capture).toBe('denied');
    // a new, explicit start tries again
    expect(t.controller.startLocal('en-US')).toEqual({ ok: true });
    expect(t.view().capture).toBe('listening');
  });

  it('network errors reach the UI as one throttled warning, never a storm', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    for (let i = 0; i < 6; i++) t.rec().error('network');
    expect(t.notices.filter((n) => n.code === 'captions.network')).toHaveLength(1);
    expect(t.notices[0]).toMatchObject({ level: 'warn' });
    expect(t.view().capture).toBe('listening');
  });

  it('an unavailable recogniser (the engine gave up) is a state, with a notice', () => {
    const t = rig();
    t.controller.startLocal('xx-XX');
    t.rec().error('language-not-supported');
    expect(t.view().capture).toBe('unavailable');
    expect(t.notices[0]).toMatchObject({ code: 'captions.language' });
  });
});

describe('reception: one admission point', () => {
  it('a DataChannel speech message becomes a line of the channel owner', () => {
    const t = rig();
    t.mux.deliver(BOB, { text: 'hello', final: true, lang: 'en-GB', at: 5 });
    expect(t.lines).toEqual([{ peerId: BOB, speech: { text: 'hello', final: true, lang: 'en-GB', at: 5 } }]);
  });

  it('a relayed body becomes a line of the server-set sender; the author is never read from the body', () => {
    const t = rig();
    t.emit('caption.relay', { body: { text: 'ciao', final: false, at: 7, peerId: CARA, senderId: CARA, name: 'Mallory' } }, BOB);
    expect(t.lines).toEqual([{ peerId: BOB, speech: { text: 'ciao', final: false, at: 7 } }]);
  });

  it('drops a relay from nobody, from the local user, from an unknown peer, sealed or malformed', () => {
    const t = rig();
    const ok = { text: 'x', final: true, at: 1 };
    t.emit('caption.relay', { body: ok });
    t.emit('caption.relay', { body: ok }, SELF);
    t.emit('caption.relay', { body: ok }, GONE);
    t.emit('caption.relay', { body: { v: 1, alg: 'A256GCM', iv: 'aa', ct: 'bb' } }, BOB);
    t.emit('caption.relay', { body: { text: 'x', final: 'yes', at: 1 } }, BOB);
    t.emit('caption.relay', { body: { text: 'x', final: true, at: -1 } }, BOB);
    t.emit('caption.relay', { body: { text: 'x', final: true, at: 1.5 } }, BOB);
    t.emit('caption.relay', { body: { text: 'x', final: true, at: 1, lang: 'not a tag!' } }, BOB);
    t.emit('caption.relay', { body: { text: '   ', final: true, at: 1 } }, BOB);
    t.emit('caption.relay', { body: { text: 'y'.repeat(1001), final: true, at: 1 } }, BOB);
    t.emit('caption.relay', { body: ['x'] }, BOB);
    expect(t.lines).toEqual([]);
    expect(speechBodyOf({ text: 'ok', final: true, at: 1, lang: 'it' })).toEqual({ text: 'ok', final: true, lang: 'it', at: 1 });
  });

  it('the same message over both paths is shown once (a channel that opens halfway through), per sender', () => {
    const t = rig();
    const msg = { text: 'uno', final: true, at: 11 };
    t.mux.deliver(BOB, msg);
    t.emit('caption.relay', { body: msg }, BOB);
    expect(t.lines).toHaveLength(1);
    // the other order
    const next = { text: 'due', final: true, at: 12 };
    t.emit('caption.relay', { body: next }, BOB);
    t.mux.deliver(BOB, next);
    expect(t.lines).toHaveLength(2);
    // another sender saying the same words at the same instant is another line; an interim and a final differ
    t.mux.deliver(CARA, msg);
    t.mux.deliver(BOB, { ...msg, final: false });
    expect(t.lines).toHaveLength(4);
  });

  it('remembers a bounded number of lines per peer', () => {
    const t = rig();
    for (let i = 0; i < DEDUPE_MEMORY + 5; i++) {
      t.mux.deliver(BOB, { text: 'same', final: true, at: i });
      t.clock.advance(RECEIVE_WINDOW_MS);
    }
    t.mux.deliver(BOB, { text: 'same', final: true, at: 0 }); // forgotten: shown again
    expect(t.lines).toHaveLength(DEDUPE_MEMORY + 6);
  });

  it('a flood from one peer is cut at RECEIVE_RATE_MAX per window; the window moves on the injected clock', () => {
    const t = rig();
    for (let i = 0; i < RECEIVE_RATE_MAX + 30; i++) t.mux.deliver(BOB, { text: `m${String(i)}`, final: true, at: i });
    expect(t.lines).toHaveLength(RECEIVE_RATE_MAX);
    t.mux.deliver(CARA, { text: 'other peer', final: true, at: 1 });
    expect(t.lines).toHaveLength(RECEIVE_RATE_MAX + 1);
    t.clock.advance(RECEIVE_WINDOW_MS);
    t.mux.deliver(BOB, { text: 'later', final: true, at: 999 });
    expect(t.lines).toHaveLength(RECEIVE_RATE_MAX + 2);
  });

  it('a peer that leaves is forgotten (its dedupe memory and its answer)', () => {
    const t = rig();
    t.env.presenter = true;
    void t.controller.requestStart('en-US');
    t.mux.deliver(BOB, { text: 'a', final: true, at: 1 });
    t.emit('room.peer.left', { peerId: BOB, reason: 'left' });
    t.mux.deliver(BOB, { text: 'a', final: true, at: 1 });
    expect(t.lines).toHaveLength(2);
  });
});

describe('captions for everybody', () => {
  it('a presenter request shows the consent prompt and captures NOTHING before the answer', () => {
    const t = rig();
    t.emit('caption.request_start', asked('it-IT'), BOB);
    expect(t.view()).toMatchObject({ running: true, lang: 'it-IT', engine: 'webspeech', requestedBy: BOB, consent: 'pending', capture: 'off' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    expect(t.sentOf('caption.consent')).toEqual([]);
  });

  it('accept tells the requester and starts the capture in the requested language; decline tells them no and captures nothing', () => {
    const t = rig();
    t.emit('caption.request_start', asked('it-IT'), BOB);
    expect(t.controller.accept()).toEqual({ ok: true });
    expect(t.send).toHaveBeenCalledWith('caption.consent', { accepted: true }, { targetPeerId: BOB });
    expect(t.view()).toMatchObject({ consent: 'accepted', capture: 'listening', captureLang: 'it-IT' });
    expect(t.rec().langs).toEqual(['it-IT']);

    const u = rig();
    FakeRecognizer.reset();
    u.emit('caption.request_start', asked('es-ES'), CARA);
    u.controller.decline();
    expect(u.send).toHaveBeenCalledWith('caption.consent', { accepted: false }, { targetPeerId: CARA });
    expect(u.view()).toMatchObject({ consent: 'declined', capture: 'off' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    expect(u.controller.accept()).toEqual({ ok: false, code: 'no_request' }); // answered: nothing pending
  });

  it('accepting with the microphone off asks for confirmation; the confirmation proceeds', () => {
    const t = rig();
    t.env.micWanted = false;
    t.env.micOnAir = false;
    t.emit('caption.request_start', asked(), BOB);
    expect(t.controller.accept()).toEqual({ ok: false, code: 'mic_off' });
    expect(t.view().consent).toBe('pending');
    expect(t.send).not.toHaveBeenCalled();
    expect(t.controller.accept({ micOffConfirmed: true })).toEqual({ ok: true });
    expect(t.view()).toMatchObject({ consent: 'accepted', capture: 'paused' });
  });

  it('a Whisper request cannot be accepted by a controller without a Whisper source, only declined', () => {
    const t = rig();
    t.emit('caption.request_start', asked('en-US', 'whisper'), BOB);
    expect(t.view()).toMatchObject({ engine: 'whisper', consent: 'pending' });
    expect(t.controller.accept()).toEqual({ ok: false, code: 'engine_unavailable' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    t.controller.decline();
    expect(t.view().consent).toBe('declined');
  });

  it('ignores a request without a server-set sender and one from the local user; an identical repeat is not asked twice', () => {
    const t = rig();
    t.emit('caption.request_start', asked());
    t.emit('caption.request_start', asked(), SELF);
    expect(t.views).toHaveLength(0);
    t.emit('caption.request_start', asked('it-IT'), BOB);
    t.controller.decline();
    t.emit('caption.request_start', asked('it-IT'), BOB);
    expect(t.view().consent).toBe('declined');
    // a changed request is a new question, and a capture that was agreed to goes on until answered
    t.emit('caption.request_start', asked('fr-FR'), BOB);
    expect(t.view()).toMatchObject({ consent: 'pending', lang: 'fr-FR' });
  });

  it('a new request while capturing keeps the capture until answered, then switches language without a second recogniser', () => {
    const t = rig();
    t.emit('caption.request_start', asked('it-IT'), BOB);
    t.controller.accept();
    t.emit('caption.request_start', asked('en-GB'), CARA);
    expect(t.view()).toMatchObject({ consent: 'pending', capture: 'listening', captureLang: 'it-IT' });
    t.controller.accept();
    expect(t.view()).toMatchObject({ consent: 'accepted', captureLang: 'en-GB', requestedBy: CARA });
    expect(t.rec().langs).toEqual(['it-IT', 'en-GB']);
    expect(FakeRecognizer.instances).toHaveLength(1);
    // declining a later request ends the capture that the earlier one started
    t.emit('caption.request_start', asked('de-DE'), BOB);
    t.controller.decline();
    expect(t.view().capture).toBe('off');
    expect(t.rec().running).toBe(false);
  });

  it('stopLocal after accepting is a refusal after the fact: the requester is told and the same request is not asked again', () => {
    const t = rig();
    t.emit('caption.request_start', asked(), BOB);
    t.controller.accept();
    t.send.mockClear();
    t.controller.stopLocal();
    expect(t.send).toHaveBeenCalledWith('caption.consent', { accepted: false }, { targetPeerId: BOB });
    expect(t.view()).toMatchObject({ consent: 'declined', capture: 'off', running: true });
    t.emit('room.joined', joined('room-1', { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB }));
    t.emit('caption.request_start', asked(), BOB);
    expect(t.view().consent).toBe('declined');
  });

  it('caption.stop ends a capture that a request started, also the hub\'s own with the sender of a member that is gone', () => {
    const t = rig();
    t.emit('caption.request_start', asked(), BOB);
    t.controller.accept();
    t.emit('caption.stop', {}, GONE); // stop d'ufficio: the sender is no longer a peer
    expect(t.view()).toMatchObject({ running: false, consent: 'none', capture: 'off', lang: null, requestedBy: null });
    expect(t.rec().running).toBe(false);
    t.clock.advance(100_000);
    expect(t.rec().startCalls).toBe(1);
  });

  it('caption.stop leaves the user\'s own captions running', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    t.emit('caption.stop', {}, BOB);
    expect(t.view().capture).toBe('listening');
    expect(t.rec().running).toBe(true);
  });

  describe('as the requester', () => {
    it('only a presenter-level user can ask; Whisper and a malformed language are refused before any request', async () => {
      const t = rig();
      await expect(t.controller.requestStart('en-US')).resolves.toEqual({ ok: false, code: 'forbidden' });
      t.env.presenter = true;
      await expect(t.controller.requestStart('en-US', { engine: 'whisper' })).resolves.toEqual({ ok: false, code: 'engine_unavailable' });
      await expect(t.controller.requestStart('not a tag')).resolves.toEqual({ ok: false, code: 'invalid_language' });
      await expect(t.controller.stopForEveryone()).resolves.toEqual({ ok: true });
      t.env.presenter = false;
      await expect(t.controller.stopForEveryone()).resolves.toEqual({ ok: false, code: 'forbidden' });
      expect(t.request.mock.calls.map((c) => c[0])).toEqual(['caption.stop']);
    });

    it('asks to confirm when the microphone is off; its own capture starts when the hub acknowledges', async () => {
      const t = rig();
      t.env.presenter = true;
      t.env.micWanted = false;
      await expect(t.controller.requestStart('it-IT')).resolves.toEqual({ ok: false, code: 'mic_off' });
      expect(t.request).not.toHaveBeenCalled();
      t.env.micWanted = true;
      const pending = t.controller.requestStart('it-IT');
      expect(FakeRecognizer.instances).toHaveLength(0); // not before the ack
      await expect(pending).resolves.toEqual({ ok: true });
      expect(t.request).toHaveBeenCalledWith('caption.request_start', { language: 'it-IT', engine: 'webspeech' });
      expect(t.view()).toMatchObject({ running: true, requestedBy: SELF, consent: 'accepted', capture: 'listening' });
      expect(t.rec().langs).toEqual(['it-IT']);
    });

    it('a refused request starts nothing and reports the code (and the wait, when the hub gives one)', async () => {
      const t = rig();
      t.env.presenter = true;
      t.request.mockRejectedValueOnce(new SignalingRequestError('rate.limited', 'slow', { code: 'rate.limited', message: 'x', retryAfterMs: 2500 }));
      await expect(t.controller.requestStart('en-US')).resolves.toEqual({ ok: false, code: 'rate.limited', retryAfterMs: 2500 });
      t.request.mockRejectedValueOnce(new Error('offline'));
      await expect(t.controller.requestStart('en-US')).resolves.toEqual({ ok: false, code: 'client.disconnected' });
      expect(FakeRecognizer.instances).toHaveLength(0);
      expect(t.views).toHaveLength(0);
    });

    it('stopForEveryone sends caption.stop and closes the local state (the hub does not echo it to the requester)', async () => {
      const t = rig();
      t.env.presenter = true;
      await t.controller.requestStart('en-US');
      await expect(t.controller.stopForEveryone()).resolves.toEqual({ ok: true });
      expect(t.request).toHaveBeenLastCalledWith('caption.stop', {});
      expect(t.view()).toMatchObject({ running: false, capture: 'off', consent: 'none' });
      expect(t.rec().running).toBe(false);
    });

    it('collects the answers of the members; ignores them when not the requester, from non-members, and forgets a peer that leaves', async () => {
      const t = rig();
      t.emit('caption.consent', { accepted: true }, BOB); // nobody asked
      expect(t.views).toHaveLength(0);
      t.env.presenter = true;
      await t.controller.requestStart('en-US');
      t.emit('caption.consent', { accepted: true }, BOB);
      t.emit('caption.consent', { accepted: false }, CARA);
      t.emit('caption.consent', { accepted: true }, GONE);
      t.emit('caption.consent', { accepted: true });
      expect(t.view().consents).toEqual({ [BOB]: true, [CARA]: false });
      t.emit('room.peer.left', { peerId: BOB, reason: 'left' });
      expect(t.view().consents).toEqual({ [CARA]: false });
    });

    it('a request acknowledged after the controller was disposed starts nothing', async () => {
      const t = rig();
      t.env.presenter = true;
      let release: (v: unknown) => void = () => undefined;
      t.request.mockReturnValueOnce(new Promise((r) => { release = r; }));
      const pending = t.controller.requestStart('en-US');
      t.controller.dispose();
      release({ kind: 'ack' });
      await expect(pending).resolves.toEqual({ ok: false, code: 'disposed' });
      expect(FakeRecognizer.instances).toHaveLength(0);
    });
  });

  describe('room.joined: a late joiner, a resume, another room', () => {
    it('a late joiner is asked once; a resume with the same state does not ask again, whatever the answer', () => {
      const t = rig();
      const state = { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB };
      t.emit('room.joined', joined('room-1', state));
      expect(t.view()).toMatchObject({ running: true, consent: 'pending', requestedBy: BOB, capture: 'off' });
      expect(FakeRecognizer.instances).toHaveLength(0);
      t.controller.accept();
      t.emit('room.joined', joined('room-1', state)); // resumed session
      expect(t.view()).toMatchObject({ consent: 'accepted', capture: 'listening' });
      expect(FakeRecognizer.instances).toHaveLength(1);
      t.emit('room.joined', joined('room-1', { ...state, language: 'fr-FR' })); // the request changed while away
      expect(t.view()).toMatchObject({ consent: 'pending', lang: 'fr-FR' });
    });

    it('a snapshot without captions ends a request whose stop was missed, but not the user\'s own captions', () => {
      const t = rig();
      t.emit('room.joined', joined('room-1', { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB }));
      t.controller.accept();
      t.emit('room.joined', joined('room-1'));
      expect(t.view()).toMatchObject({ running: false, consent: 'none', capture: 'off' });
      t.controller.startLocal('en-US');
      t.emit('room.joined', joined('room-1'));
      expect(t.view().capture).toBe('listening');
    });

    it('moving to another room drops the consent and the capture of the old one, then applies the new state', () => {
      const t = rig();
      t.emit('room.joined', joined('room-1', { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB }));
      t.controller.accept();
      t.controller.startLocal('en-US'); // own captions too: also belongs to the old room
      t.emit('room.joined', joined('breakout-1'));
      expect(t.view()).toMatchObject({ running: false, consent: 'none', capture: 'off' });
      expect(t.rec().running).toBe(false);
    });

    it('a snapshot that names the local user as requester does not prompt them', () => {
      const t = rig();
      t.emit('room.joined', joined('room-1', { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: SELF }));
      expect(t.view()).toMatchObject({ running: true, consent: 'none', requestedBy: SELF });
    });
  });
});

describe('cleanup', () => {
  it('dispose aborts the recogniser, clears timers and listeners, and resets the view; nothing reacts afterwards', () => {
    const t = rig();
    t.mux.open.add(BOB);
    t.env.peers = [BOB];
    t.controller.startLocal('en-US');
    t.rec().result([['a', false]]);
    t.rec().result([['ab', false]]); // an interim is waiting for its slot
    expect(t.clock.pending).toBe(1);
    expect(t.mux.listeners).toBe(1);
    t.controller.dispose();
    expect(t.clock.pending).toBe(0);
    expect(t.mux.listeners).toBe(0);
    expect(t.rec().running).toBe(false);
    expect(t.rec().abortCalls).toBe(1);
    expect(t.view()).toMatchObject({ running: false, capture: 'off', consent: 'none', captureLang: null });
    const sent = t.mux.sent.length;
    t.rec().result([['late', true]]);
    t.mux.deliver(BOB, { text: 'late', final: true, at: 1 });
    t.emit('caption.request_start', asked(), BOB);
    expect(t.mux.sent).toHaveLength(sent);
    expect(t.lines.some((l) => l.speech.text === 'late')).toBe(false);
    expect(t.view().consent).toBe('none');
    expect(t.controller.startLocal('en-US')).toEqual({ ok: false, code: 'disposed' });
    t.controller.dispose(); // idempotent
  });

  it('the room exit disposes it', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    t.bus.emit('room.exit', { reason: 'user' });
    expect(t.rec().running).toBe(false);
    expect(t.mux.listeners).toBe(0);
  });

  it('releasing the capture leaves the shared engine idle (no restart timers)', () => {
    const t = rig();
    t.controller.startLocal('en-US');
    t.controller.stopLocal();
    t.clock.advance(200_000);
    expect(t.rec().startCalls).toBe(1);
    expect(t.clock.pending).toBe(0);
  });
});

// ---- Whisper (P5-T15): the second source of the capture --------------------------------------------------------------------------------

describe('Whisper source', () => {
  it('offers the engine only with a source that this browser can run and a server that switches it on', () => {
    expect(rig().controller.engines).toEqual({ webspeech: true, whisper: false });
    expect(rig({ whisper: true }).controller.engines).toEqual({ webspeech: true, whisper: true });
    expect(rig({ whisper: true, whisperSupported: false }).controller.engines).toEqual({ webspeech: true, whisper: false });
    expect(rig({ whisper: true, whisperEnabled: false }).controller.engines).toEqual({ webspeech: true, whisper: false });
    expect(rig({ whisper: true, supported: false }).controller.engines).toEqual({ webspeech: false, whisper: true });
  });

  it('own captions with Whisper subscribe to the Whisper source, not to the recogniser, and share what it returns', () => {
    const t = rig({ whisper: true });
    t.mux.open.add(BOB);
    t.env.peers = [BOB];
    expect(t.controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
    expect(t.view()).toMatchObject({ capture: 'listening', captureLang: 'it-IT' });
    expect(t.whisper.live).toHaveLength(1);
    expect(t.whisper.live[0]?.options).toMatchObject({ consumer: 'captions', lang: 'it-IT' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    t.whisper.say('buongiorno');
    expect(t.mux.sent.map((s) => s.msg)).toEqual([{ t: 'speech', text: 'buongiorno', final: true, lang: 'it-IT', at: 1_000_000 }]);
    expect(t.lines).toEqual([{ peerId: SELF, speech: { text: 'buongiorno', final: true, lang: 'it-IT', at: 1_000_000 } }]);
  });

  it('a Whisper source that is absent, switched off or unable to run refuses with engine_unavailable (no recogniser fallback)', () => {
    expect(rig().controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_unavailable' });
    expect(rig({ whisper: true, whisperEnabled: false }).controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_unavailable' });
    const unsupported = rig({ whisper: true, whisperSupported: false });
    expect(unsupported.controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_unavailable' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    expect(unsupported.whisper.subs).toHaveLength(0);
  });

  it('Whisper works in a browser without a recogniser', () => {
    const t = rig({ whisper: true, supported: false });
    expect(t.controller.startLocal('it-IT')).toEqual({ ok: false, code: 'unsupported' });
    expect(t.controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
    expect(t.view().capture).toBe('listening');
  });

  it('a Whisper capture follows the microphone: released on mute, subscribed again, in the same language, on unmute', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: false });
    expect(t.whisper.live).toHaveLength(0);
    expect(t.view().capture).toBe('paused');
    t.env.micOnAir = true;
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled: true });
    expect(t.whisper.live).toHaveLength(1);
    expect(t.whisper.live[0]?.options.lang).toBe('it-IT');
    expect(t.view().capture).toBe('listening');
    expect(FakeRecognizer.instances).toHaveLength(0);
  });

  it('with the microphone off nothing subscribes until it is on the air', () => {
    const t = rig({ whisper: true });
    t.env.micOnAir = false;
    t.env.micWanted = false;
    expect(t.controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'mic_off' });
    expect(t.controller.startLocal('it-IT', { engine: 'whisper', micOffConfirmed: true })).toEqual({ ok: true });
    expect(t.view().capture).toBe('paused');
    expect(t.whisper.subs).toHaveLength(0);
  });

  it('a presenter asks the room with Whisper: the request carries the engine and the capture runs on the source', async () => {
    const t = rig({ whisper: true });
    t.env.presenter = true;
    await expect(t.controller.requestStart('en-US', { engine: 'whisper' })).resolves.toEqual({ ok: true });
    expect(t.request).toHaveBeenCalledWith('caption.request_start', { language: 'en-US', engine: 'whisper' });
    expect(t.view()).toMatchObject({ running: true, engine: 'whisper', capture: 'listening' });
    expect(t.whisper.live).toHaveLength(1);
  });

  it('a presenter whose own browser cannot record can still ask the room with Whisper (no capture here)', async () => {
    const t = rig({ whisper: true, whisperSupported: false });
    t.env.presenter = true;
    await expect(t.controller.requestStart('en-US', { engine: 'whisper' })).resolves.toEqual({ ok: true });
    expect(t.view()).toMatchObject({ running: true, engine: 'whisper', capture: 'off' });
  });

  it('a Whisper request is refused by a presenter when the server does not offer it', async () => {
    const t = rig({ whisper: true, whisperEnabled: false });
    t.env.presenter = true;
    await expect(t.controller.requestStart('en-US', { engine: 'whisper' })).resolves.toEqual({ ok: false, code: 'engine_unavailable' });
    expect(t.request).not.toHaveBeenCalled();
  });

  it('accepting a Whisper request answers the requester and captures with the source; nothing is captured before', () => {
    const t = rig({ whisper: true });
    t.emit('caption.request_start', asked('de-DE', 'whisper'), BOB);
    expect(t.whisper.subs).toHaveLength(0);
    expect(t.controller.accept()).toEqual({ ok: true });
    expect(t.sentOf('caption.consent')).toEqual([{ accepted: true }]);
    expect(t.whisper.live).toHaveLength(1);
    expect(t.whisper.live[0]?.options.lang).toBe('de-DE');
    expect(FakeRecognizer.instances).toHaveLength(0);
    // the hub ends the captions: the source is released
    t.emit('caption.stop', {}, BOB);
    expect(t.whisper.live).toHaveLength(0);
    expect(t.view().capture).toBe('off');
  });

  it('accept refuses a Whisper request this browser cannot serve, with the Whisper reason; Web Speech keeps its own', () => {
    const a = rig({ whisper: true, whisperSupported: false });
    a.emit('caption.request_start', asked('en-US', 'whisper'), BOB);
    expect(a.controller.accept()).toEqual({ ok: false, code: 'engine_unavailable' });
    const b = rig({ whisper: true, supported: false });
    b.emit('caption.request_start', asked('en-US', 'webspeech'), BOB);
    expect(b.controller.accept()).toEqual({ ok: false, code: 'unsupported' });
  });

  it('changing the engine under a running capture releases the old source first', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT');
    expect(t.rec().running).toBe(true);
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    expect(t.rec().running).toBe(false);
    expect(t.whisper.live).toHaveLength(1);
    t.controller.startLocal('it-IT');
    expect(t.whisper.live).toHaveLength(0);
    expect(t.rec().running).toBe(true);
  });

  it('setLanguage reaches the Whisper subscription', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    expect(t.controller.setLanguage('fr-FR')).toEqual({ ok: true });
    expect(t.whisper.subs[0]?.langs).toEqual(['it-IT', 'fr-FR']);
    expect(t.view().captureLang).toBe('fr-FR');
  });

  it('stopping, leaving and a room change release the Whisper subscription', () => {
    const t = rig({ whisper: true });
    t.emit('room.joined', joined('room-1'));
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    t.controller.stopLocal();
    expect(t.whisper.live).toHaveLength(0);
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    t.emit('room.joined', joined('room-2'));
    expect(t.whisper.live).toHaveLength(0);
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    t.bus.emit('room.exit', {} as never);
    expect(t.whisper.live).toHaveLength(0);
    expect(t.view().capture).toBe('off');
  });

  it('what the source reports: a fatal stop ends the capture with a notice, a pause and a failure are notices only', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    t.whisper.fail({ code: 'rate-limited', fatal: false });
    t.whisper.fail({ code: 'service-error', fatal: false });
    t.whisper.fail({ code: 'network', fatal: false });
    expect(t.notices.map((n) => [n.level, n.code])).toEqual([
      ['warn', 'captions.rate'],
      ['warn', 'captions.service'],
      ['warn', 'captions.network'],
    ]);
    expect(t.view().capture).toBe('listening');
    t.whisper.fail({ code: 'unavailable', fatal: true });
    expect(t.view().capture).toBe('unavailable');
    expect(t.whisper.live).toHaveLength(0);
    expect(t.notices.at(-1)).toMatchObject({ level: 'error', code: 'captions.unavailable' });
  });

  it('an inert subscription (a browser that cannot record) is reported as unavailable, not as listening', () => {
    const t = rig({ whisper: true });
    t.whisper.subscribe = () => ({ active: false, setLanguage: () => undefined, release: () => undefined });
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    expect(t.view().capture).toBe('unavailable');
    expect(t.notices.at(-1)?.code).toBe('captions.unsupported');
  });
});

// ---- Whisper and the room key (#clavis): the audio would reach the server in clear ---------------------------------------------------------

describe('Whisper in a sealed room', () => {
  it('is not on offer: engines say so and every way in is refused with its own code; Web Speech is not affected', async () => {
    const t = rig({ whisper: true, sealed: true });
    expect(t.controller.engines).toEqual({ webspeech: true, whisper: false });
    expect(t.controller.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_e2ee' });
    t.env.presenter = true;
    await expect(t.controller.requestStart('it-IT', { engine: 'whisper' })).resolves.toEqual({ ok: false, code: 'engine_e2ee' });
    expect(t.request).not.toHaveBeenCalled();
    expect(t.whisper.subs).toHaveLength(0);
    expect(t.controller.startLocal('it-IT')).toEqual({ ok: true });
    expect(t.rec().running).toBe(true);
  });

  it('a Whisper request that arrives is shown but cannot be accepted: nothing is captured and the requester is not told yes', () => {
    const t = rig({ whisper: true, sealed: true });
    t.emit('caption.request_start', asked('en-US', 'whisper'), BOB);
    expect(t.view().consent).toBe('pending');
    expect(t.controller.accept()).toEqual({ ok: false, code: 'engine_e2ee' });
    expect(t.sentOf('caption.consent')).toEqual([]);
    expect(t.whisper.subs).toHaveLength(0);
    t.controller.decline();
    expect(t.sentOf('caption.consent')).toEqual([{ accepted: false }]);
  });

  it('a key that arrives while Whisper captures (pending -> on) stops the capture, tells the user, and a request-started one tells the requester', () => {
    const t = rig({ whisper: true });
    t.emit('caption.request_start', asked('de-DE', 'whisper'), BOB);
    t.controller.accept();
    expect(t.whisper.live).toHaveLength(1);
    t.env.sealed = true;
    t.controller.sealedChanged();
    expect(t.whisper.live).toHaveLength(0);
    expect(t.view().capture).toBe('off');
    expect(t.sentOf('caption.consent')).toEqual([{ accepted: true }, { accepted: false }]);
    expect(t.notices.at(-1)).toMatchObject({ level: 'warn', code: 'captions.sealed' });
    // and it cannot be started again
    expect(t.controller.startLocal('de-DE', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_e2ee' });
  });

  it('a paused Whisper capture (microphone off) stops too', () => {
    const t = rig({ whisper: true });
    t.env.micOnAir = false;
    t.controller.startLocal('it-IT', { engine: 'whisper', micOffConfirmed: true });
    expect(t.view().capture).toBe('paused');
    t.env.sealed = true;
    t.controller.sealedChanged();
    expect(t.view().capture).toBe('off');
    expect(t.notices.at(-1)?.code).toBe('captions.sealed');
  });

  it('a change of the key does not touch a Web Speech capture, nor a room that is not sealed', () => {
    const a = rig({ whisper: true });
    a.controller.startLocal('it-IT');
    a.env.sealed = true;
    a.controller.sealedChanged();
    expect(a.view().capture).toBe('listening');
    expect(a.notices).toEqual([]);
    const b = rig({ whisper: true });
    b.controller.startLocal('it-IT', { engine: 'whisper' });
    b.controller.sealedChanged();
    expect(b.view().capture).toBe('listening');
  });
});

// ---- the microphone going out of air (flush) and the explicit restart ----------------------------------------------------------------------------

describe('Whisper and the microphone', () => {
  const micEvent = (t: Rig, enabled: boolean): void => {
    t.env.micOnAir = enabled;
    t.bus.emit('media.local', { role: 'mic', stream: null, enabled });
  };

  it('a mute releases the subscription with flush, and the answer that comes after is still shared although the capture is paused', () => {
    const t = rig({ whisper: true });
    t.mux.open.add(BOB);
    t.env.peers = [BOB];
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    micEvent(t, false);
    expect(t.whisper.subs[0]).toMatchObject({ active: false, flushed: true });
    expect(t.view().capture).toBe('paused');
    t.whisper.sayDrained('ultima frase');
    expect(t.lines.map((l) => l.speech.text)).toEqual(['ultima frase']);
    expect(t.mux.sent.map((s) => s.msg['text'])).toEqual(['ultima frase']);
    // only that one answer
    t.whisper.sayDrained('altro');
    expect(t.lines).toHaveLength(1);
  });

  it('what a mute was still transcribing is not shown after the captions were stopped, left, or the room changed', () => {
    for (const end of ['stop', 'exit', 'room'] as const) {
      const t = rig({ whisper: true });
      t.emit('room.joined', joined('room-1'));
      t.controller.startLocal('it-IT', { engine: 'whisper' });
      micEvent(t, false);
      if (end === 'stop') t.controller.stopLocal();
      else if (end === 'exit') t.bus.emit('room.exit', {} as never);
      else t.emit('room.joined', joined('room-2'));
      t.whisper.sayDrained('troppo tardi');
      expect(t.lines).toEqual([]);
    }
  });

  it('Web Speech is released with the same call and ignores the flush: the last interim is promoted as before', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT');
    t.rec().result([['quasi finito', false]]);
    micEvent(t, false);
    expect(t.lines.at(-1)?.speech).toMatchObject({ text: 'quasi finito', final: true });
    expect(t.rec().running).toBe(false);
  });

  it('only the user\'s start is a restart: the first subscription is, the one that resumes after an unmute is not', () => {
    const t = rig({ whisper: true });
    t.controller.startLocal('it-IT', { engine: 'whisper' });
    micEvent(t, false);
    micEvent(t, true);
    expect(t.whisper.subs).toHaveLength(2);
    expect(t.whisper.subs[0]?.options.restart).toBe(true);
    expect('restart' in (t.whisper.subs[1]?.options ?? {})).toBe(false);
    // accepting a request is an explicit start too
    const u = rig({ whisper: true });
    u.emit('caption.request_start', asked('en-US', 'whisper'), BOB);
    u.controller.accept();
    expect(u.whisper.subs[0]?.options.restart).toBe(true);
  });
});

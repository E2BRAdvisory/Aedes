/** P5-T13: the facade of the captions engine against the real stores, bindings and session. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { FakeRecognizer, FakeRecognizerCtor } from '../core/speech/testing';
import { SpeechEngine, getSpeechEngine, setSpeechEngine, type SpeechSource } from '../core/speech/SpeechEngine';
import { FakeClock } from '../core/webrtc/testing/FakePeerConnection';
import { bindStores } from '../store/bindings';
import { collabStore } from '../store/collabStore';
import { mediaStore } from '../store/mediaStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { joined, peerInfo, srv } from '../store/testing';
import { buildCaptions, clavisService, getCaptions, getSharedSpeechEngine, saveCaptionsFile, setCaptions, type CaptionsHandle } from './services';

const ME = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const SPEECH_HANDLERS = new Set<(peerId: string, msg: never) => void>();

let bus: EventBus;
let unbind: () => void;
let handle: CaptionsHandle | null = null;
let clock: FakeClock;
const sent: { type: string; payload: unknown; options?: unknown }[] = [];
const dcSent: { peerId: string; msg: unknown }[] = [];
const client = {
  request: (type: string, payload: unknown): Promise<never> => {
    sent.push({ type, payload });
    return Promise.resolve({ kind: 'ack', result: undefined } as never);
  },
  send: (type: string, payload: unknown, options?: unknown): boolean => {
    sent.push({ type, payload, options });
    return true;
  },
};
const mux = {
  on: ((_t: 'speech', fn: (peerId: string, msg: never) => void) => {
    SPEECH_HANDLERS.add(fn);
    return () => void SPEECH_HANDLERS.delete(fn);
  }) as never,
  fallbackActive: () => false,
  send: ((peerId: string, msg: unknown) => {
    dcSent.push({ peerId, msg });
    return Promise.resolve();
  }) as never,
};

function build(): CaptionsHandle {
  const engine = new SpeechEngine({ recognizer: FakeRecognizerCtor, clock });
  handle = buildCaptions({ bus, mux, client: client as never, engine, clock });
  setCaptions(handle.api);
  return handle;
}
const rec = (): FakeRecognizer => {
  const r = FakeRecognizer.instances[0];
  if (r === undefined) throw new Error('no recogniser');
  return r;
};
const captions = () => collabStore.getState().captions;
/** The microphone as the media layer leaves it: a stream, on the air or not (muted = not wanted either). */
const micOn = (on: boolean): void => {
  mediaStore.getState().setLocalTrack('mic', {} as MediaStream, on);
};

beforeEach(() => {
  FakeRecognizer.reset();
  SPEECH_HANDLERS.clear();
  sent.length = 0;
  dcSent.length = 0;
  clock = new FakeClock();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: ME, role: 'guest' });
  peersStore.getState().reset();
  collabStore.getState().reset();
  mediaStore.getState().reset();
  micOn(true);
  bus = createEventBus();
  unbind = bindStores(bus);
});
afterEach(() => {
  handle?.dispose();
  handle = null;
  setCaptions(null);
  unbind();
  vi.restoreAllMocks();
});

describe('the inert default', () => {
  it('captures nothing and refuses every command as disconnected', async () => {
    const api = getCaptions();
    expect(api.active).toBe(false);
    expect(api.engines().whisper).toBe(false);
    expect(await api.requestStart('it-IT')).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await api.stopForEveryone()).toEqual({ ok: false, code: 'client.disconnected' });
    expect(api.startLocal('it-IT')).toEqual({ ok: false, code: 'client.disconnected' });
    expect(api.accept()).toEqual({ ok: false, code: 'client.disconnected' });
    expect(api.setLanguage('it-IT')).toEqual({ ok: false, code: 'client.disconnected' });
    expect(() => {
      api.stopLocal();
      api.decline();
    }).not.toThrow();
  });

  it('offers the 36 languages with names in the interface language, and the browser language when the catalogue has it', () => {
    const api = getCaptions();
    expect(api.languages('en')).toHaveLength(36);
    expect(api.languages('it').find((l) => l.tag === 'de-DE')?.label).toMatch(/tedesco/i);
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('pt');
    expect(api.defaultLanguage()).toBe('pt-BR');
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('xx');
    expect(api.defaultLanguage()).toBe('en-US');
  });

  it('setCaptions(null) restores it and returns the previous API', () => {
    const h = build();
    expect(getCaptions()).toBe(h.api);
    expect(setCaptions(null)).toBe(h.api);
    expect(getCaptions().active).toBe(false);
  });
});

describe('buildCaptions: the controller in the store', () => {
  it('the user\'s own captions: capture state in the store, the speech goes to the peers and into the box as "You"', () => {
    const h = build();
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo(BOB)]);
    expect(h.api.active).toBe(true);
    expect(h.api.supported()).toBe(true);
    expect(h.api.startLocal('it-IT')).toEqual({ ok: true });
    expect(captions()).toMatchObject({ capture: 'listening', captureLang: 'it-IT', running: false });
    rec().result([['ciao a tutti', true]]);
    expect(captions().lines).toMatchObject([{ peerId: ME, text: 'ciao a tutti', final: true }]);
    expect(dcSent).toMatchObject([{ peerId: BOB, msg: { t: 'speech', text: 'ciao a tutti', final: true } }]);
    expect(captions().lines[0]?.name).toBeUndefined(); // the local user has no kept name: the box says "You"
  });

  it('a line of a peer keeps the peer\'s name (the transcript is saved after the peer has left); interim lines interleave in place', () => {
    build();
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo(BOB, { displayName: 'Bruno' }), peerInfo('cara', { displayName: 'Cara' })]);
    for (const h of SPEECH_HANDLERS) h(BOB, { t: 'speech', text: 'one', final: false, at: 1 } as never);
    for (const h of SPEECH_HANDLERS) h('cara', { t: 'speech', text: 'uno', final: false, at: 2 } as never);
    for (const h of SPEECH_HANDLERS) h(BOB, { t: 'speech', text: 'one two', final: true, at: 3 } as never);
    expect(captions().lines.map((l) => [l.name, l.text, l.final])).toEqual([
      ['Bruno', 'one two', true],
      ['Cara', 'uno', false],
    ]);
  });

  it('a presenter asks the room: the hub is asked, the requester is Verde at once, and the answers are counted', async () => {
    roomStore.setState({ role: 'host' });
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo(BOB)]);
    const h = build();
    expect(await h.api.requestStart('de-DE')).toEqual({ ok: true });
    expect(sent[0]).toMatchObject({ type: 'caption.request_start', payload: { language: 'de-DE', engine: 'webspeech' } });
    expect(captions()).toMatchObject({ running: true, lang: 'de-DE', requestedBy: ME, consent: 'accepted', capture: 'listening' });
    bus.emit('caption.consent', srv('caption.consent', { accepted: true }, { senderId: BOB, targetPeerId: ME }));
    expect(captions().consents).toEqual({ [BOB]: true });
    expect(await h.api.stopForEveryone()).toEqual({ ok: true });
    expect(captions()).toMatchObject({ running: false, requestedBy: null, capture: 'off', consents: {} });
  });

  it('a guest cannot ask the room; the microphone off needs a confirmation', async () => {
    const h = build();
    expect(await h.api.requestStart('it-IT')).toEqual({ ok: false, code: 'forbidden' });
    micOn(false);
    expect(h.api.startLocal('it-IT')).toEqual({ ok: false, code: 'mic_off' });
    expect(h.api.startLocal('it-IT', { micOffConfirmed: true })).toEqual({ ok: true });
  });

  it('a request from a presenter asks the user first: nothing is captured until accept()', () => {
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo(BOB, { role: 'host' } as never)]);
    const h = build();
    bus.emit('caption.request_start', srv('caption.request_start', { language: 'fr-FR', engine: 'webspeech' }, { senderId: BOB }));
    expect(captions()).toMatchObject({ running: true, lang: 'fr-FR', engine: 'webspeech', requestedBy: BOB, consent: 'pending', capture: 'off' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    expect(h.api.accept()).toEqual({ ok: true });
    expect(sent.find((s) => s.type === 'caption.consent')).toMatchObject({ payload: { accepted: true }, options: { targetPeerId: BOB } });
    expect(captions()).toMatchObject({ consent: 'accepted', capture: 'listening', captureLang: 'fr-FR' });
  });

  it('declining captures nothing and tells the requester', () => {
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo(BOB)]);
    const h = build();
    bus.emit('caption.request_start', srv('caption.request_start', { language: 'fr-FR', engine: 'webspeech' }, { senderId: BOB }));
    h.api.decline();
    expect(sent.find((s) => s.type === 'caption.consent')).toMatchObject({ payload: { accepted: false } });
    expect(captions()).toMatchObject({ consent: 'declined', capture: 'off' });
    expect(FakeRecognizer.instances).toHaveLength(0);
  });

  it('room.joined mirrors the room state before a controller exists, and a late controller keeps it', () => {
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo(ME), [peerInfo(BOB)], { captions: { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB } })));
    expect(captions()).toMatchObject({ running: true, lang: 'it-IT', engine: 'webspeech', requestedBy: BOB });
    build();
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo(ME), [peerInfo(BOB)], { captions: { active: true, language: 'it-IT', engine: 'webspeech', requestedBy: BOB } })));
    expect(captions()).toMatchObject({ consent: 'pending', requestedBy: BOB }); // asked once, now that someone can answer
    bus.emit('room.joined', srv('room.joined', joined('r', peerInfo(ME), [peerInfo(BOB)])));
    expect(captions()).toMatchObject({ running: false, engine: null, requestedBy: null, consent: 'none' });
  });

  it('caption.stop clears the room state and the answers, and keeps the transcript', () => {
    build();
    collabStore.getState().addCaption({ peerId: BOB, text: 'kept', final: true, lang: null, at: 1 });
    bus.emit('caption.request_start', srv('caption.request_start', { language: 'fr-FR', engine: 'webspeech' }, { senderId: BOB }));
    bus.emit('caption.stop', srv('caption.stop', {}, { senderId: BOB }));
    expect(captions()).toMatchObject({ running: false, engine: null, requestedBy: null, consent: 'none', consents: {} });
    expect(captions().lines).toHaveLength(1);
  });
});

describe('buildCaptions: lifetime', () => {
  it('dispose stops the recogniser, drops the listeners and resets the slice (also the caption box UI state); a second call is harmless', () => {
    const h = build();
    h.api.startLocal('it-IT');
    collabStore.getState().setCaptionsState({ pinned: true, maximized: true, startOpen: true });
    collabStore.getState().addCaption({ peerId: BOB, text: 'x', final: true, lang: null, at: 1 });
    h.dispose();
    expect(rec().abortCalls).toBeGreaterThan(0);
    expect(SPEECH_HANDLERS.size).toBe(0);
    expect(captions()).toMatchObject({ running: false, capture: 'off', lines: [], pinned: false, maximized: false, startOpen: false });
    expect(() => {
      h.dispose();
    }).not.toThrow();
    expect(clock.pending).toBe(0);
  });

  it('the room exit disposes the controller on its own', () => {
    const h = build();
    h.api.startLocal('it-IT');
    bus.emit('room.exit', { reason: 'left' } as never);
    expect(h.controller.supported).toBe(true);
    expect(captions().capture).toBe('off');
    expect(SPEECH_HANDLERS.size).toBe(0);
  });

  it('a browser without a recogniser: not supported, no engine offered, a presenter can still ask the room', async () => {
    const engine = new SpeechEngine({ recognizer: null, clock });
    roomStore.setState({ role: 'presenter' });
    handle = buildCaptions({ bus, mux, client: client as never, engine, clock });
    expect(handle.api.supported()).toBe(false);
    expect(handle.api.engines()).toEqual({ webspeech: false, whisper: false });
    expect(handle.api.startLocal('it-IT')).toEqual({ ok: false, code: 'unsupported' });
    expect(await handle.api.requestStart('it-IT')).toEqual({ ok: true });
    expect(captions()).toMatchObject({ running: true, capture: 'off', consent: 'accepted' });
  });
});

describe('getSharedSpeechEngine (for the voice commands, P5-T14)', () => {
  it('is the tab\'s one engine, the same that the captions subscribe to: a second consumer shares it and the captions language wins', () => {
    const engine = new SpeechEngine({ recognizer: FakeRecognizerCtor, clock });
    const previous = setSpeechEngine(engine);
    try {
      expect(getSharedSpeechEngine()).toBe(engine);
      expect(getSharedSpeechEngine()).toBe(getSpeechEngine());
      handle = buildCaptions({ bus, mux, client: client as never, clock }); // no engine injected: the tab's one
      const heard: string[] = [];
      const sub = getSharedSpeechEngine().subscribe({ consumer: 'commands', lang: 'de-DE', onResult: (r) => heard.push(`${r.lang}:${r.text}`) });
      expect(handle.api.startLocal('it-IT')).toEqual({ ok: true });
      expect(getSharedSpeechEngine().getState().consumers).toEqual(['commands', 'captions']);
      expect(FakeRecognizer.instances).toHaveLength(1);
      rec().result([['apri la lavagna', true]]);
      expect(heard).toEqual(['it-IT:apri la lavagna']);
      sub.release();
      handle.dispose();
      expect(getSharedSpeechEngine().getState().status).toBe('idle'); // nothing left subscribed: the recogniser is released
    } finally {
      setSpeechEngine(previous);
    }
  });
});

describe('saveCaptionsFile', () => {
  it('downloads the text as a plain text file under the given name', async () => {
    let blob: Blob | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blob = b as Blob;
      return 'blob:x';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    saveCaptionsFile('Ada: hi\n', 'captions-r.txt');
    expect(names).toEqual(['captions-r.txt']);
    expect((blob as unknown as Blob).type).toBe('text/plain;charset=utf-8');
    expect(await (blob as unknown as Blob).text()).toBe('Ada: hi\n');
  });
});

describe('Whisper and the room key, with the real key state (P5-T15)', () => {
  const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
  const ROOM = 'ae-room-1';
  const features = { webSpeech: true, whisper: { enabled: true, segmentSeconds: 3 } };
  interface Live {
    active: boolean;
    flushed: boolean;
  }
  const subs: Live[] = [];
  const whisper: SpeechSource = {
    supported: true,
    subscribe: () => {
      const entry: Live = { active: true, flushed: false };
      subs.push(entry);
      return {
        get active() {
          return entry.active;
        },
        setLanguage: () => undefined,
        release: (o) => {
          entry.active = false;
          entry.flushed = o?.flush === true;
        },
      };
    },
  };
  const buildWithWhisper = (): CaptionsHandle => {
    const engine = new SpeechEngine({ recognizer: FakeRecognizerCtor, clock });
    handle = buildCaptions({ bus, mux, client: client as never, engine, whisper, clock });
    setCaptions(handle.api);
    return handle;
  };
  beforeEach(() => {
    subs.length = 0;
    roomStore.setState({ serverInfo: { features: { captions: features } } as never });
    window.history.replaceState(null, '', '/join/' + ROOM);
  });
  afterEach(() => {
    clavisService.reset({ forget: true });
    roomStore.setState({ serverInfo: null });
  });

  it('is on offer without a key', () => {
    const h = buildWithWhisper();
    expect(h.api.e2ee()).toBe(false);
    expect(h.api.engines().whisper).toBe(true);
    expect(h.api.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
  });

  it.each(['pending', 'error'] as const)('is not offered nor accepted while the key is %s (the room expects one)', async (status) => {
    if (status === 'error') vi.spyOn(crypto.subtle, 'importKey').mockRejectedValue(new Error('no webcrypto'));
    window.history.replaceState(null, '', '/join/' + ROOM + '#clavis=' + KEY);
    await clavisService.capture(ROOM);
    expect(clavisService.getSnapshot().status).toBe(status);
    const h = buildWithWhisper();
    expect(h.api.e2ee()).toBe(true);
    expect(h.api.engines().whisper).toBe(false);
    expect(h.api.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: false, code: 'engine_e2ee' });
    expect(subs).toHaveLength(0);
    expect(h.api.startLocal('it-IT')).toEqual({ ok: true }); // Web Speech: its text is sealed by the relay codec
  });

  it('a key that turns on while Whisper captures stops the capture', async () => {
    const h = buildWithWhisper();
    expect(h.api.startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
    expect(captions().capture).toBe('listening');
    window.history.replaceState(null, '', '/join/' + ROOM + '#clavis=' + KEY);
    await clavisService.capture(ROOM); // the room now expects a key
    clavisService.installRelayCodec({ setRelayCodec: () => undefined }); // ... and it turns on
    expect(captions().capture).toBe('off');
    expect(subs[0]).toMatchObject({ active: false, flushed: false });
  });

  it('the subscription to the key is gone with the engine', async () => {
    const h = buildWithWhisper();
    h.api.startLocal('it-IT', { engine: 'whisper' });
    h.dispose();
    handle = null;
    window.history.replaceState(null, '', '/join/' + ROOM + '#clavis=' + KEY);
    await clavisService.capture(ROOM);
    clavisService.installRelayCodec({ setRelayCodec: () => undefined });
    expect(sent).toEqual([]); // (no consent answer, nothing: the controller was already gone)
  });
});

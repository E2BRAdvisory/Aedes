/** P5-T14: the voice commands facade over the real stores and the shared speech engine. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpeechEngine } from '../core/speech/SpeechEngine';
import { FakeRecognizer, FakeRecognizerCtor } from '../core/speech/testing';
import { FakeClock } from '../core/webrtc/testing/FakePeerConnection';
import { collabStore } from '../store/collabStore';
import { mediaStore } from '../store/mediaStore';
import { settingsStore } from '../store/settingsStore';
import { buildVoice, getVoice, setVoice, setVoiceActions, subscribeVoiceEngine, voiceHelp, voiceLanguageFor, voiceLanguages, type VoiceActions, type VoiceHandle } from './services';

let clock: FakeClock;
let engine: SpeechEngine;
let handle: VoiceHandle | null = null;
let actions: { available: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn> };
const micOn = (on: boolean): void => {
  mediaStore.getState().setLocalTrack('mic', on ? ({} as MediaStream) : null, on);
};
const voice = () => collabStore.getState().voice;
const rec = (): FakeRecognizer => {
  const r = FakeRecognizer.instances[0];
  if (r === undefined) throw new Error('no recogniser');
  return r;
};
const say = (text: string): void => {
  rec().result([[text, true]]);
};
function build(): VoiceHandle {
  handle = buildVoice({ engine, clock });
  setVoice(handle.api);
  return handle;
}

beforeEach(() => {
  clock = new FakeClock();
  FakeRecognizer.reset();
  engine = new SpeechEngine({ recognizer: FakeRecognizerCtor, clock });
  collabStore.getState().reset();
  mediaStore.getState().reset();
  settingsStore.getState().set('language', null);
  micOn(true);
  actions = { available: vi.fn(() => true), run: vi.fn() };
  setVoiceActions(actions as unknown as VoiceActions);
});
afterEach(() => {
  handle?.dispose();
  handle = null;
  setVoice(null);
  setVoiceActions(null);
  engine.dispose();
});

describe('the voice commands facade', () => {
  it('outside a room visit it is inert: nothing supported, every call a no-op', () => {
    const api = getVoice();
    expect(api.active).toBe(false);
    expect(api.supported()).toBe(false);
    api.enable();
    api.setLanguage('it');
    api.confirmLeave();
    expect(voice()).toMatchObject({ enabled: false, status: 'off' });
  });

  it('setVoice notifies the subscribers and returns the previous one; null restores the inert one', () => {
    const seen: boolean[] = [];
    const off = subscribeVoiceEngine(() => seen.push(getVoice().active));
    const h = build();
    expect(getVoice()).toBe(h.api);
    setVoice(null);
    off();
    setVoice(h.api);
    expect(seen).toEqual([true, false]);
  });

  it('lists the ten languages and the help: 64 commands in groups, in the language asked for', () => {
    expect(voiceLanguages().map((l) => l.id)).toEqual(['en', 'it', 'es', 'fr', 'de', 'pt', 'ru', 'zh', 'ja', 'ar']);
    const help = voiceHelp('it');
    expect(help.flatMap((g) => g.commands)).toHaveLength(64);
    expect(help.find((g) => g.group === 'panels')?.commands.find((c) => c.id === 'chatOpen')?.phrases).toContain('apri la chat');
    expect(voiceLanguageFor('de-AT')).toBe('de');
    expect(voiceLanguageFor('ko')).toBe('en');
  });
});

describe('buildVoice', () => {
  it('enable() listens on the shared engine in the command language; the state is in collabStore.voice', () => {
    const h = build();
    expect(h.api.active && h.api.supported()).toBe(true);
    h.api.enable();
    expect(voice()).toMatchObject({ enabled: true, status: 'listening', lang: 'en' });
    expect(engine.getState().consumers).toEqual(['commands']);
    expect(rec().lang).toBe('en-US');
  });

  it('starts in the language of the interface when it is one of the ten', () => {
    settingsStore.getState().set('language', 'it');
    build();
    expect(voice().lang).toBe('it');
  });

  it('follows the microphone: muted it releases the recogniser, back on the air it listens again', () => {
    const h = build();
    h.api.enable();
    micOn(false);
    expect(voice()).toMatchObject({ enabled: true, status: 'needs-mic' });
    expect(engine.getState().consumers).toEqual([]);
    micOn(true);
    expect(voice().status).toBe('listening');
    expect(engine.getState().consumers).toEqual(['commands']);
  });

  it('a command heard runs through the actions of the room page, and the banner is in the store', () => {
    build().api.enable();
    say('open settings');
    expect(actions.available).toHaveBeenCalledWith('settingsOpen');
    expect(actions.run).toHaveBeenCalledWith('settingsOpen');
    expect(voice().banner).toMatchObject({ tone: 'ok', text: 'open settings' });
    clock.advance(2_800);
    expect(voice().banner).toBeNull();
  });

  it('with no actions mounted nothing is offered: the command is heard and not run', () => {
    setVoiceActions(null);
    build().api.enable();
    say('open settings');
    expect(voice().banner).toMatchObject({ tone: 'unavailable' });
  });

  it('the actions are read when the command is heard, not when the engine was built (a page that mounts later still works)', () => {
    setVoiceActions(null);
    build().api.enable();
    setVoiceActions(actions as unknown as VoiceActions);
    say('open settings');
    expect(actions.run).toHaveBeenCalledWith('settingsOpen');
  });

  it('leaving asks first: only the buttons or a yes leave', () => {
    const h = build();
    h.api.enable();
    say('leave the room');
    expect(voice().leavePending).toBe(true);
    expect(actions.run).not.toHaveBeenCalled();
    h.api.confirmLeave();
    expect(actions.run).toHaveBeenCalledWith('leave');
    expect(voice().leavePending).toBe(false);
  });

  it('push-to-talk released while the last words are still interim: they are acted on before the recogniser goes', () => {
    build().api.enable();
    rec().result([['open settings', false]]);
    expect(actions.run).not.toHaveBeenCalled();
    micOn(false); // the microphone leaves the air
    expect(actions.run).toHaveBeenCalledWith('settingsOpen');
    expect(engine.getState().consumers).toEqual([]);
  });

  it('the captions and the commands share ONE recogniser', () => {
    build().api.enable();
    const captions = engine.subscribe({ consumer: 'captions', lang: 'it-IT', onResult: () => undefined });
    expect(FakeRecognizer.instances).toHaveLength(1);
    expect(voice()).toMatchObject({ overridden: true, engineLang: 'it-IT' });
    captions.release();
    expect(voice().overridden).toBe(false);
  });

  it('dispose() releases the recogniser, clears the state, drops the microphone listener, and is idempotent', () => {
    const h = build();
    h.api.enable();
    say('leave the room');
    h.dispose();
    h.dispose();
    expect(engine.getState().consumers).toEqual([]);
    expect(voice()).toMatchObject({ enabled: false, status: 'off', banner: null, leavePending: false });
    micOn(false);
    micOn(true);
    expect(engine.getState().consumers).toEqual([]); // nothing listens any more
    expect(clock.pending).toBe(0);
  });

  it('the listener of the microphone is removed with the engine (not merely ignored)', () => {
    const off = vi.fn();
    const spy = vi.spyOn(mediaStore, 'subscribe').mockReturnValue(off);
    try {
      const h = build();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(off).not.toHaveBeenCalled();
      h.dispose();
      h.dispose();
      expect(off).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('a browser without a recogniser: the facade says so and enabling changes nothing', () => {
    engine.dispose();
    engine = new SpeechEngine({ recognizer: null, clock });
    const h = build();
    expect(h.api.supported()).toBe(false);
    h.api.enable();
    expect(voice()).toMatchObject({ enabled: false, status: 'unsupported' });
  });
});

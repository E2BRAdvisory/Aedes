import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeClock } from '../webrtc/testing/FakePeerConnection';
import { SpeechEngine } from './SpeechEngine';
import { FakeRecognizer, FakeRecognizerCtor } from './testing';
import {
  BANNER_MS,
  INTERIM_FLUSH_MS,
  LEAVE_CONFIRM_MS,
  VOICE_COMMAND_COUNT,
  VOICE_COMMAND_IDS,
  VOICE_GROUPS,
  VOICE_LANGUAGES,
  VOICE_RECOGNIZE,
  VoiceCommandController,
  findVoiceCommand,
  normalizeVoiceTranscript,
  voiceLangOfTag,
  voicePhraseCollisions,
  voicePhrases,
  type VoiceCommandId,
  type VoiceEnv,
  type VoiceLangId,
  type VoiceView,
} from './voiceCommands';

const LANGS = VOICE_LANGUAGES.map((l) => l.id);

describe('the catalogue', () => {
  it('has 64 distinct commands', () => {
    expect(VOICE_COMMAND_IDS).toHaveLength(VOICE_COMMAND_COUNT);
    expect(new Set(VOICE_COMMAND_IDS).size).toBe(VOICE_COMMAND_COUNT);
  });

  it('has the 10 languages, each with a distinct tag', () => {
    expect(LANGS).toEqual(['en', 'it', 'es', 'fr', 'de', 'pt', 'ru', 'zh', 'ja', 'ar']);
    expect(new Set(VOICE_LANGUAGES.map((l) => l.tag)).size).toBe(10);
  });

  it.each(LANGS)('%s: the 64 ids are all there, each with at least one phrase, and nothing else', (lang) => {
    const table = voicePhrases(lang);
    expect(Object.keys(table).sort()).toEqual([...VOICE_COMMAND_IDS].sort());
    for (const id of VOICE_COMMAND_IDS) {
      const list = table[id];
      expect(list.length, id).toBeGreaterThan(0);
      for (const phrase of list) expect(normalizeVoiceTranscript(phrase, lang), id + ': ' + phrase).not.toBe('');
    }
  });

  it.each(LANGS)('%s: no phrase belongs to two commands', (lang) => {
    expect(voicePhraseCollisions(lang)).toEqual([]);
  });

  it.each(LANGS)('%s: every phrase finds its own command', (lang) => {
    for (const id of VOICE_COMMAND_IDS) {
      for (const phrase of voicePhrases(lang)[id]) expect(findVoiceCommand(phrase, lang), phrase).toBe(id);
    }
  });

  it('the phrases are not shared across commands even in upper case and with punctuation around them', () => {
    expect(findVoiceCommand('  Mute Me!  ', 'en')).toBe('micOff');
    expect(findVoiceCommand('Raise, my hand.', 'en')).toBe('handRaise');
  });

  it('every command is listed in exactly one help group', () => {
    const listed = VOICE_GROUPS.flatMap((g) => [...g.ids]);
    expect(listed.sort()).toEqual([...VOICE_COMMAND_IDS].sort());
  });

  it('screen sharing, fullscreen and picture-in-picture are not commands (they need a gesture)', () => {
    for (const id of VOICE_COMMAND_IDS) expect(id).not.toMatch(/screen|fullscreen|pip|picture/i);
  });

  // What is said to the other participants all the time ("mute", "louder", "help", "hand up") must not act by itself, and what the room sees
  // (the microphone, the camera, the hand, leaving, the shared board, document and video, captions, the recording) must be a deliberate phrase.
  const ROOM_EFFECT: readonly VoiceCommandId[] = [
    'micOff', 'camOn', 'camOff', 'swapCamera', 'handRaise', 'handLower', 'leave', 'whiteboardOpen', 'whiteboardClose', 'editorOpen', 'editorClose',
    'shareVideo', 'captionsStart', 'captionsStop', 'recordStop', 'recordPause', 'recordResume',
  ];
  const CONVERSATIONAL: readonly VoiceCommandId[] = ['volumeUp', 'volumeDown', 'commandsHelp'];
  const wordsOf = (phrase: string, lang: VoiceLangId): number => {
    const n = normalizeVoiceTranscript(phrase, lang);
    return lang === 'zh' || lang === 'ja' ? n.length : n.split(' ').length;
  };

  it.each(LANGS)('%s: no one-word phrase for a command the room sees, nor for volume and help', (lang) => {
    const min = lang === 'zh' || lang === 'ja' ? 4 : 2; // no spaces in Chinese and Japanese: four characters at least
    for (const id of [...ROOM_EFFECT, ...CONVERSATIONAL]) {
      for (const phrase of voicePhrases(lang)[id]) expect(wordsOf(phrase, lang), id + ': ' + phrase).toBeGreaterThanOrEqual(min);
    }
  });

  it('the typical interjections are not commands in any language', () => {
    const says: [VoiceLangId, string][] = [
      ['en', 'mute'], ['en', 'help'], ['en', 'louder'], ['en', 'quieter'], ['it', 'muta'], ['it', 'aiuto'], ['de', 'stumm'], ['de', 'melden'], ['de', 'lauter'], ['de', 'leiser'],
      ['de', 'hilfe'], ['ru', 'громче'], ['ru', 'тише'], ['es', 'ayuda'], ['fr', 'aide'], ['pt', 'ajuda'], ['zh', '静音'], ['ja', 'ミュート'], ['ja', 'ヘルプ'], ['ar', 'مساعدة'],
    ];
    for (const [lang, text] of says) expect(findVoiceCommand(text, lang), lang + ': ' + text).toBeNull();
  });

  it('every command still has a phrase, and the deliberate ones still work', () => {
    expect(findVoiceCommand('mute me', 'en')).toBe('micOff');
    expect(findVoiceCommand('hand heben', 'de')).toBe('handRaise');
    expect(findVoiceCommand('volume up', 'en')).toBe('volumeUp');
    expect(findVoiceCommand('what can I say', 'en')).toBe('commandsHelp');
  });

  it('each recognize command points at its own language', () => {
    expect(Object.keys(VOICE_RECOGNIZE)).toHaveLength(10);
    expect(new Set(Object.values(VOICE_RECOGNIZE)).size).toBe(10);
    for (const lang of LANGS) {
      // in every language, saying the name of language X switches to X
      for (const [id, target] of Object.entries(VOICE_RECOGNIZE)) {
        const first = voicePhrases(lang)[id as VoiceCommandId][0];
        expect(first, id).toBeDefined();
        expect(findVoiceCommand(first ?? '', lang)).toBe(id);
        expect(target).toBeDefined();
      }
    }
  });
});

describe('normalisation', () => {
  it('ignores case, accents and punctuation (Latin and Cyrillic)', () => {
    expect(normalizeVoiceTranscript('  SÌ,  Esci! ', 'it')).toBe('si esci');
    expect(normalizeVoiceTranscript('Quitter l’appel', 'fr')).toBe('quitter l appel');
    expect(normalizeVoiceTranscript('Тёмная ТЕМА', 'ru')).toBe('темная тема');
    expect(findVoiceCommand('Sí, salir', 'es')).toBe('leaveConfirm');
    expect(findVoiceCommand('Schließe den Chat', 'de')).toBe('chatClose');
  });

  it('folds the accents of the same word the same way on both sides', () => {
    expect(findVoiceCommand('volume giu', 'it')).toBe('volumeDown');
    expect(findVoiceCommand('volume giù', 'it')).toBe('volumeDown');
  });

  it('Japanese and Chinese: no spaces, no punctuation, and a diacritic mark is kept (か is not が)', () => {
    expect(findVoiceCommand('チャット を 開く。', 'ja')).toBe('chatOpen');
    expect(findVoiceCommand('打开 聊天，', 'zh')).toBe('chatOpen');
    expect(normalizeVoiceTranscript('が', 'ja')).not.toBe(normalizeVoiceTranscript('か', 'ja'));
    expect(findVoiceCommand('比例16:9', 'zh')).toBe('ratio169');
    expect(findVoiceCommand('アスペクト比4:3', 'ja')).toBe('ratio43');
  });

  it('Arabic: vowel signs, tatweel, the variants of alef and ta marbuta, and Arabic-Indic digits are folded', () => {
    expect(findVoiceCommand('اِفْتَح الدردشة', 'ar')).toBe('chatOpen');
    expect(findVoiceCommand('افتح الدّردشــة', 'ar')).toBe('chatOpen');
    expect(findVoiceCommand('نسبة الأبعاد ١٦ ٩', 'ar')).toBe('ratio169');
  });

  it('numbers: "16:9" and "16 9" are the same utterance', () => {
    expect(findVoiceCommand('aspect ratio 16:9', 'en')).toBe('ratio169');
    expect(findVoiceCommand('aspect ratio 16 9', 'en')).toBe('ratio169');
  });

  it('only a whole utterance matches, never a word inside a sentence', () => {
    expect(findVoiceCommand('please mute', 'en')).toBeNull();
    expect(findVoiceCommand('I said mute me yesterday', 'en')).toBeNull();
    expect(findVoiceCommand('', 'en')).toBeNull();
    expect(findVoiceCommand('   ...   ', 'en')).toBeNull();
    expect(findVoiceCommand('mute me '.repeat(40), 'en')).toBeNull(); // far too long to be a command
  });

  it('maps a BCP-47 tag to a command language by its primary subtag', () => {
    expect(voiceLangOfTag('it-IT')).toBe('it');
    expect(voiceLangOfTag('zh-TW')).toBe('zh');
    expect(voiceLangOfTag('pt_BR')).toBe('pt');
    expect(voiceLangOfTag('ko-KR')).toBeNull();
    expect(voiceLangOfTag(null)).toBeNull();
    expect(voiceLangOfTag('')).toBeNull();
  });
});

// ---- the controller -------------------------------------------------------------------------------------------------------------

let clock: FakeClock;
let engine: SpeechEngine;
let views: VoiceView[];
let mic: boolean;
let offered: Set<VoiceCommandId> | 'all';
let ran: VoiceCommandId[];
let runResult: () => Promise<void> | void;
let ctl: VoiceCommandController;

const env = (): VoiceEnv => ({
  micOnAir: () => mic,
  available: (id) => offered === 'all' || offered.has(id),
  run: (id) => {
    ran.push(id);
    return runResult();
  },
  defaultTag: () => 'en-GB',
});
const rec = (): FakeRecognizer => {
  const r = FakeRecognizer.instances[0];
  if (r === undefined) throw new Error('no recogniser');
  return r;
};
const view = (): VoiceView => {
  const v = views.at(-1);
  if (v === undefined) throw new Error('no view');
  return v;
};
const say = (text: string, final = true): void => {
  rec().result([[text, final]]);
};
const make = (): VoiceCommandController => new VoiceCommandController({ engine, env: env(), sink: (v) => views.push(v), clock });

beforeEach(() => {
  clock = new FakeClock();
  FakeRecognizer.reset();
  engine = new SpeechEngine({ recognizer: FakeRecognizerCtor, clock });
  views = [];
  mic = true;
  offered = 'all';
  ran = [];
  runResult = () => undefined;
  ctl = make();
});
afterEach(() => {
  ctl.dispose();
  engine.dispose();
});

describe('VoiceCommandController: listening', () => {
  it('starts off, in the language of the interface when it is one of the ten', () => {
    expect(view()).toMatchObject({ enabled: false, status: 'off', lang: 'en', banner: null, leavePending: false });
    ctl.dispose();
    const it = new VoiceCommandController({ engine, env: { ...env(), defaultTag: () => 'it-IT' }, sink: (v) => views.push(v), clock });
    expect(view().lang).toBe('it');
    it.dispose();
    const other = new VoiceCommandController({ engine, env: { ...env(), defaultTag: () => 'ko-KR' }, sink: (v) => views.push(v), clock });
    expect(view().lang).toBe('en');
    other.dispose();
  });

  it('enable() subscribes as the commands consumer, in the language of the command set', () => {
    ctl.enable();
    expect(view()).toMatchObject({ enabled: true, status: 'listening' });
    expect(engine.getState().consumers).toEqual(['commands']);
    expect(rec().lang).toBe('en-US');
  });

  it('with the microphone off the air it does not listen; when it comes back it does', () => {
    mic = false;
    ctl.enable();
    expect(view()).toMatchObject({ enabled: true, status: 'needs-mic' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    mic = true;
    ctl.micChanged();
    expect(view().status).toBe('listening');
    mic = false;
    ctl.micChanged();
    expect(view().status).toBe('needs-mic');
    expect(engine.getState().consumers).toEqual([]);
    expect(rec().abortCalls).toBeGreaterThan(0);
  });

  it('disable() releases the recogniser at once', () => {
    ctl.enable();
    ctl.disable();
    expect(view()).toMatchObject({ enabled: false, status: 'off' });
    expect(engine.getState().consumers).toEqual([]);
  });

  it('dispose() releases the subscription and stops everything, and later calls do nothing', () => {
    ctl.enable();
    ctl.dispose();
    expect(engine.getState().consumers).toEqual([]);
    const n = views.length;
    ctl.enable();
    ctl.micChanged();
    ctl.setLanguage('it');
    expect(views).toHaveLength(n);
    expect(clock.pending).toBe(0);
  });

  it('a browser without a recogniser: unsupported, and enabling does nothing', () => {
    ctl.dispose();
    const none = new SpeechEngine({ recognizer: null, clock });
    const c = new VoiceCommandController({ engine: none, env: env(), sink: (v) => views.push(v), clock });
    expect(c.supported).toBe(false);
    c.enable();
    expect(view()).toMatchObject({ enabled: false, status: 'unsupported' });
    c.dispose();
    none.dispose();
  });

  it('a fatal engine error stops the commands for good and shows the code until it is dismissed', () => {
    ctl.enable();
    rec().error('not-allowed');
    expect(view()).toMatchObject({ enabled: false, status: 'error', error: 'not-allowed' });
    expect(view().banner).toMatchObject({ tone: 'error', text: 'not-allowed' });
    clock.advance(BANNER_MS * 3);
    expect(view().banner?.tone).toBe('error'); // it stays
    ctl.dismissBanner();
    expect(view().banner).toBeNull();
    ctl.enable(); // a new gesture retries
    expect(view()).toMatchObject({ enabled: true, status: 'listening', error: null });
  });

  it('the language of the captions wins: the view says so and the commands are read in that language', () => {
    ctl.enable();
    const captions = engine.subscribe({ consumer: 'captions', lang: 'fr-FR', onResult: () => undefined });
    expect(view()).toMatchObject({ overridden: true, engineLang: 'fr-FR' });
    say('ferme le chat'); // heard in French: it is a French command whatever the command language is
    expect(ran).toEqual(['chatClose']);
    captions.release();
    expect(view().overridden).toBe(false);
  });

  it('a language with no command set (captions in Korean) matches nothing', () => {
    ctl.enable();
    const captions = engine.subscribe({ consumer: 'captions', lang: 'ko-KR', onResult: () => undefined });
    say('mute me');
    expect(ran).toEqual([]);
    captions.release();
  });
});

describe('VoiceCommandController: commands', () => {
  beforeEach(() => {
    ctl.enable();
  });

  it('a final result that is a command runs it and shows the banner for 2.8 s', () => {
    say('Mute me');
    expect(ran).toEqual(['micOff']);
    expect(view().banner).toMatchObject({ tone: 'ok', text: 'Mute me' });
    clock.advance(BANNER_MS - 1);
    expect(view().banner).not.toBeNull();
    clock.advance(1);
    expect(view().banner).toBeNull();
  });

  it('an interim result never acts', () => {
    say('mute me', false);
    expect(ran).toEqual([]);
    expect(view().banner).toBeNull();
  });

  it('what is not a command is ignored without a banner', () => {
    say('hello everyone, how are you');
    expect(ran).toEqual([]);
    expect(view().banner).toBeNull();
  });

  it('a newer banner replaces the older one and restarts the 2.8 s', () => {
    say('mute me');
    const first = view().banner?.seq ?? 0;
    clock.advance(2_000);
    say('camera on');
    expect((view().banner?.seq ?? 0) > first).toBe(true);
    clock.advance(2_000);
    expect(view().banner?.text).toBe('camera on');
    clock.advance(800);
    expect(view().banner).toBeNull();
  });

  it('a command that is not offered here (hidden button, feature off) is heard but not run', () => {
    offered = new Set(['camOn']);
    say('mute me');
    expect(ran).toEqual([]);
    expect(view().banner).toMatchObject({ tone: 'unavailable', text: 'mute me' });
    say('camera on');
    expect(ran).toEqual(['camOn']);
  });

  it('an action that throws, or rejects, ends in a "failed" banner', async () => {
    runResult = () => {
      throw new Error('boom');
    };
    say('mute me');
    expect(view().banner?.tone).toBe('failed');
    runResult = () => Promise.reject(new Error('nope'));
    say('camera on');
    await vi.waitFor(() => {
      expect(view().banner?.text).toBe('camera on');
      expect(view().banner?.tone).toBe('failed');
    });
  });

  it('a late rejection after dispose does not touch the view', async () => {
    let reject: (e: Error) => void = () => undefined;
    runResult = () =>
      new Promise<void>((_, r) => {
        reject = r;
      });
    say('mute me');
    ctl.dispose();
    const n = views.length;
    reject(new Error('late'));
    await Promise.resolve();
    expect(views).toHaveLength(n);
  });

  it('recognize<Lang> switches the command language and the recogniser follows', () => {
    say('recognize Italian');
    expect(ran).toEqual([]); // a switch is not an action of the room
    expect(view().lang).toBe('it');
    expect(rec().langs.at(-1)).toBe('it-IT');
    say('apri la chat');
    expect(ran).toEqual(['chatOpen']);
  });

  it('an unavailable command language still switches: it is the voice commands, not a room action', () => {
    offered = new Set();
    say('recognize German');
    expect(view().lang).toBe('de');
  });

  it('the language of the heard text decides: an Italian command spoken while English is set (captions) is not an English one', () => {
    say('apri la chat'); // the recogniser ran in en-US, so this is read as English
    expect(ran).toEqual([]);
  });
});

describe('VoiceCommandController: push-to-talk release', () => {
  beforeEach(() => {
    ctl.enable();
  });
  const release = (): void => {
    mic = false;
    ctl.micChanged();
  };

  it('the last words, still interim when the microphone leaves the air, are acted on as if final, before the recogniser is released', () => {
    say('mute me', false);
    expect(ran).toEqual([]);
    release();
    expect(ran).toEqual(['micOff']);
    expect(view().banner).toMatchObject({ tone: 'ok', text: 'mute me' });
    expect(view().status).toBe('needs-mic');
    expect(engine.getState().consumers).toEqual([]);
  });

  it('the newest interim is the one that counts (the recogniser revises its guess)', () => {
    say('mute', false);
    say('mute me', false);
    release();
    expect(ran).toEqual(['micOff']);
  });

  it('a final result in between settles the matter: nothing is left to flush', () => {
    say('mute me', false);
    say('hello everyone');
    release();
    expect(ran).toEqual([]);
    mic = true;
    ctl.micChanged();
    say('camera on');
    expect(ran).toEqual(['camOn']);
    release();
    expect(ran).toEqual(['camOn']); // a command already done is not done twice
  });

  it('an interim that is not a command is dropped', () => {
    say('hello everyone', false);
    release();
    expect(ran).toEqual([]);
    expect(view().banner).toBeNull();
  });

  it('a stale interim is not a last phrase: after ' + String(INTERIM_FLUSH_MS) + ' ms it is dropped', () => {
    say('mute me', false);
    clock.advance(INTERIM_FLUSH_MS + 1);
    release();
    expect(ran).toEqual([]);
  });

  it('the flushed phrase is not kept for the next time the microphone comes back and goes away', () => {
    say('mute me', false);
    release();
    mic = true;
    ctl.micChanged();
    release();
    expect(ran).toEqual(['micOff']);
  });

  it('turning the commands off drops the interim without acting', () => {
    say('mute me', false);
    ctl.disable();
    ctl.enable();
    release();
    expect(ran).toEqual([]);
  });

  it('the flush honours the same rules: "yes" with no question open is nothing, an unavailable command is only heard', () => {
    say('yes', false);
    release();
    expect(ran).toEqual([]);
    mic = true;
    ctl.micChanged();
    offered = new Set();
    say('mute me', false);
    release();
    expect(ran).toEqual([]);
    expect(view().banner?.tone).toBe('unavailable');
  });

  it('a "leave" caught by the flush opens the question, and nothing is left without its recogniser', () => {
    say('leave the room', false);
    release();
    expect(view().leavePending).toBe(true);
    expect(ran).toEqual([]);
  });
});

describe('VoiceCommandController: a fatal error of the captions\' language', () => {
  beforeEach(() => {
    ctl.enable();
  });

  it('names the captions\' language when the recogniser was running in it, not in the commands\'', () => {
    const captions = engine.subscribe({ consumer: 'captions', lang: 'ko-KR', onResult: () => undefined });
    expect(view()).toMatchObject({ overridden: true, engineLang: 'ko-KR' });
    rec().error('language-not-supported');
    expect(view()).toMatchObject({ status: 'error', error: 'language-not-supported', errorLang: 'ko-KR' });
    expect(view().banner).toMatchObject({ tone: 'error', text: 'language-not-supported', detail: 'ko-KR' });
    captions.release();
  });

  it('says nothing about the captions when the commands\' own language failed', () => {
    rec().error('language-not-supported');
    expect(view()).toMatchObject({ status: 'error', errorLang: null });
    expect(view().banner?.detail).toBeNull();
  });

  it('a retry clears it', () => {
    const captions = engine.subscribe({ consumer: 'captions', lang: 'ko-KR', onResult: () => undefined });
    rec().error('language-not-supported');
    captions.release();
    ctl.enable();
    expect(view()).toMatchObject({ errorLang: null, error: null });
  });
});

describe('VoiceCommandController: leaving by voice', () => {
  beforeEach(() => {
    ctl.enable();
  });

  it('"leave" asks first and does not leave', () => {
    say('leave the room');
    expect(ran).toEqual([]);
    expect(view()).toMatchObject({ leavePending: true });
    expect(view().banner).toMatchObject({ tone: 'ask' });
    clock.advance(BANNER_MS * 2);
    expect(view().banner?.tone).toBe('ask'); // the question stays while it is open
  });

  it('"yes" after the question leaves, once', () => {
    say('leave the room');
    say('yes');
    expect(ran).toEqual(['leave']);
    expect(view()).toMatchObject({ leavePending: false, banner: null });
    say('yes');
    expect(ran).toEqual(['leave']);
  });

  it('"no" and silence cancel; leaving is not run', () => {
    say('leave the room');
    say('no');
    expect(ran).toEqual([]);
    expect(view().leavePending).toBe(false);
    say('leave the room');
    clock.advance(LEAVE_CONFIRM_MS);
    expect(view()).toMatchObject({ leavePending: false, banner: null });
    say('yes');
    expect(ran).toEqual([]);
  });

  it('"yes" and "no" do nothing when no question is open', () => {
    say('yes');
    say('no');
    say('confirm');
    expect(ran).toEqual([]);
    expect(view().banner).toBeNull();
  });

  it('while the question is open nothing else is acted on', () => {
    say('leave the room');
    say('mute me');
    say('recognize Italian');
    expect(ran).toEqual([]);
    expect(view().lang).toBe('en');
  });

  it('the buttons of the dialog do the same as the voice', () => {
    say('leave the room');
    ctl.cancelLeave();
    expect(view().leavePending).toBe(false);
    ctl.confirmLeave(); // nothing is open: nothing happens
    expect(ran).toEqual([]);
    say('leave the room');
    ctl.confirmLeave();
    expect(ran).toEqual(['leave']);
  });

  it('a leave that is not offered (hidden button) is heard but opens no question', () => {
    offered = new Set(['micOff']);
    say('leave the room');
    expect(view()).toMatchObject({ leavePending: false });
    expect(view().banner?.tone).toBe('unavailable');
  });

  it('a muted microphone or disable() leaves the question to its timer or closes it; a fatal error closes it', () => {
    say('leave the room');
    ctl.disable();
    expect(view().leavePending).toBe(false);
    expect(clock.pending).toBe(0);
    ctl.enable();
    say('leave the room');
    rec().error('not-allowed');
    expect(view().leavePending).toBe(false);
  });
});

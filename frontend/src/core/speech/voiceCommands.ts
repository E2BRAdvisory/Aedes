/**
 * Voice commands ([05] P5-T14). Plain TypeScript: no React, no store. The words live in `commands/<lang>.ts`; this module normalises what
 * the recogniser heard, finds the command, and runs a small controller on top of the tab's shared `SpeechEngine`.
 *
 * Rules:
 *  - **exact match**: the whole utterance, normalised, must equal one phrase of the command language. Case, accents (not for Japanese
 *    and Chinese, where a mark changes the character) and punctuation do not count; nothing is matched "inside" a sentence, so a
 *    conversation does not trigger commands by accident;
 *  - **only final results** act; an interim one acts only in one case: the microphone leaves the air (push-to-talk released) while the
 *    last words were still interim, and then only if they are fresh (`INTERIM_FLUSH_MS`) - the recogniser is about to be released
 *    and would never finalise them (the same rule as the captions' last phrase);
 *  - the engine runs in the captions' language when the captions are on (the captions' language wins, see `SpeechEngine`): the command
 *    set used is that of the language the engine actually ran in (`SpeechResult.lang`), and nothing is matched if that language has no set;
 *  - **gesture-only actions are not commands**: screen sharing, fullscreen and picture-in-picture need a user gesture a voice cannot give;
 *    starting a recording picks a screen, so a recording can only be OPENED, paused, resumed or stopped by voice;
 *  - **leaving asks first**: "leave" opens a question that lasts `LEAVE_CONFIRM_MS`; only then "yes" / "no" count, and outside it they
 *    are ignored (they are far too common in a conversation to ever act on their own);
 *  - the recogniser listens only while the voice commands are on AND the microphone is on the air: a muted user is not listened to;
 *  - `recognize<Lang>` changes the command language (the recogniser language follows, unless the captions hold it);
 *  - the controller owns one subscription and releases it on disable, on a muted microphone, on a fatal engine error and on `dispose()`.
 */
import type { SessionClock } from '../webrtc/PeerSession';
import { REAL_CLOCK } from '../webrtc/PeerSession';
import type { SpeechEngine, SpeechEngineError, SpeechEngineState, SpeechFailureCode, SpeechResult, SpeechSubscription } from './SpeechEngine';
import { phrasesAr } from './commands/ar';
import { phrasesDe } from './commands/de';
import { phrasesEn } from './commands/en';
import { phrasesEs } from './commands/es';
import { phrasesFr } from './commands/fr';
import { phrasesIt } from './commands/it';
import { phrasesJa } from './commands/ja';
import { phrasesPt } from './commands/pt';
import { phrasesRu } from './commands/ru';
import { phrasesZh } from './commands/zh';

// ---- the catalogue -------------------------------------------------------------------------------------------------------------

export const VOICE_COMMAND_IDS = [
  // the user's own media and hand
  'micOff', 'camOn', 'camOff', 'swapCamera', 'handRaise', 'handLower',
  // leaving (confirmed)
  'leave', 'leaveConfirm', 'leaveCancel',
  // panels
  'chatOpen', 'chatClose', 'filesOpen', 'participantsOpen', 'settingsOpen', 'settingsClose', 'networkOpen', 'networkClose',
  // recording (opening, pausing, resuming and stopping: starting needs a gesture)
  'recordingOpen', 'recordStop', 'recordPause', 'recordResume',
  // collaboration
  'whiteboardOpen', 'whiteboardClose', 'editorOpen', 'editorClose', 'shareVideo', 'captionsStart', 'captionsStop',
  // appearance
  'themeDark', 'themeLight', 'viewAuto', 'viewGrid', 'viewSpeaker', 'viewSidebar', 'mirrorOn', 'mirrorOff', 'fitCover', 'fitContain',
  'ratio169', 'ratio43', 'ratio11', 'barTop', 'barBottom',
  // preferences
  'soundsOn', 'soundsOff', 'announcementsOn', 'announcementsOff', 'volumeUp', 'volumeDown', 'shortcutsOn', 'shortcutsOff',
  'buttonsKeepVisible', 'buttonsAutoHide',
  // the voice commands themselves
  'commandsHelp',
  'recognizeEn', 'recognizeIt', 'recognizeEs', 'recognizeFr', 'recognizeDe', 'recognizePt', 'recognizeRu', 'recognizeZh', 'recognizeJa', 'recognizeAr',
] as const;
export type VoiceCommandId = (typeof VOICE_COMMAND_IDS)[number];
export const VOICE_COMMAND_COUNT = 64;

export type VoicePhrases = Readonly<Record<VoiceCommandId, readonly string[]>>;

export const VOICE_LANGUAGES = [
  { id: 'en', tag: 'en-US', name: 'English' },
  { id: 'it', tag: 'it-IT', name: 'Italiano' },
  { id: 'es', tag: 'es-ES', name: 'Español' },
  { id: 'fr', tag: 'fr-FR', name: 'Français' },
  { id: 'de', tag: 'de-DE', name: 'Deutsch' },
  { id: 'pt', tag: 'pt-BR', name: 'Português' },
  { id: 'ru', tag: 'ru-RU', name: 'Русский' },
  { id: 'zh', tag: 'zh-CN', name: '中文' },
  { id: 'ja', tag: 'ja-JP', name: '日本語' },
  { id: 'ar', tag: 'ar-SA', name: 'العربية' },
] as const;
export type VoiceLangId = (typeof VOICE_LANGUAGES)[number]['id'];

const PHRASES: Readonly<Record<VoiceLangId, VoicePhrases>> = {
  en: phrasesEn, it: phrasesIt, es: phrasesEs, fr: phrasesFr, de: phrasesDe, pt: phrasesPt, ru: phrasesRu, zh: phrasesZh, ja: phrasesJa, ar: phrasesAr,
};

/** The language a `recognize<Lang>` command switches to. */
export const VOICE_RECOGNIZE: Readonly<Partial<Record<VoiceCommandId, VoiceLangId>>> = {
  recognizeEn: 'en', recognizeIt: 'it', recognizeEs: 'es', recognizeFr: 'fr', recognizeDe: 'de',
  recognizePt: 'pt', recognizeRu: 'ru', recognizeZh: 'zh', recognizeJa: 'ja', recognizeAr: 'ar',
};

export type VoiceGroup = 'media' | 'panels' | 'recording' | 'collab' | 'appearance' | 'preferences' | 'voice';
/** How the help lists the commands. Every command is in exactly one group. */
export const VOICE_GROUPS: readonly { group: VoiceGroup; ids: readonly VoiceCommandId[] }[] = [
  { group: 'media', ids: ['micOff', 'camOn', 'camOff', 'swapCamera', 'handRaise', 'handLower', 'leave', 'leaveConfirm', 'leaveCancel'] },
  { group: 'panels', ids: ['chatOpen', 'chatClose', 'filesOpen', 'participantsOpen', 'settingsOpen', 'settingsClose', 'networkOpen', 'networkClose'] },
  { group: 'recording', ids: ['recordingOpen', 'recordStop', 'recordPause', 'recordResume'] },
  { group: 'collab', ids: ['whiteboardOpen', 'whiteboardClose', 'editorOpen', 'editorClose', 'shareVideo', 'captionsStart', 'captionsStop'] },
  {
    group: 'appearance',
    ids: ['themeDark', 'themeLight', 'viewAuto', 'viewGrid', 'viewSpeaker', 'viewSidebar', 'mirrorOn', 'mirrorOff', 'fitCover', 'fitContain', 'ratio169', 'ratio43', 'ratio11', 'barTop', 'barBottom'],
  },
  {
    group: 'preferences',
    ids: ['soundsOn', 'soundsOff', 'announcementsOn', 'announcementsOff', 'volumeUp', 'volumeDown', 'shortcutsOn', 'shortcutsOff', 'buttonsKeepVisible', 'buttonsAutoHide'],
  },
  {
    group: 'voice',
    ids: ['commandsHelp', 'recognizeEn', 'recognizeIt', 'recognizeEs', 'recognizeFr', 'recognizeDe', 'recognizePt', 'recognizeRu', 'recognizeZh', 'recognizeJa', 'recognizeAr'],
  },
];

export function voiceLanguage(id: VoiceLangId): (typeof VOICE_LANGUAGES)[number] {
  return VOICE_LANGUAGES.find((l) => l.id === id) ?? VOICE_LANGUAGES[0];
}

/** The command language of a BCP-47 tag (`it`, `it-IT`, `zh-TW`...), by its primary subtag; `null` when there is none. */
export function voiceLangOfTag(tag: string | null | undefined): VoiceLangId | null {
  if (typeof tag !== 'string') return null;
  const primary = tag.split(/[-_]/, 1)[0]?.toLowerCase() ?? '';
  return VOICE_LANGUAGES.find((l) => l.id === primary)?.id ?? null;
}

/** The phrases of one language, as written (not normalised). */
export function voicePhrases(lang: VoiceLangId): VoicePhrases {
  return PHRASES[lang];
}

// ---- normalisation and matching ------------------------------------------------------------------------------------------------

/** Longest transcript looked at: a command is a few words; anything longer cannot match and is not worth normalising. */
const TRANSCRIPT_MAX_CHARS = 200;
const ARABIC_MARKS = /[\u{064B}-\u{065F}\u{0670}\u{0640}]/gu;
const ARABIC_DIGITS = /[\u{0660}-\u{0669}]/gu;

function normalizeArabic(s: string): string {
  return s
    .replace(ARABIC_MARKS, '')
    .replace(/[\u{0622}\u{0623}\u{0625}\u{0671}]/gu, '\u{0627}')
    .replace(/\u{0649}/gu, '\u{064A}')
    .replace(/\u{0629}/gu, '\u{0647}')
    .replace(/\u{0624}/gu, '\u{0648}')
    .replace(/\u{0626}/gu, '\u{064A}')
    .replace(ARABIC_DIGITS, (d) => String((d.codePointAt(0) ?? 0x660) - 0x660));
}

/**
 * What is compared: NFKC and lower case; the accents and other marks removed (Latin, Cyrillic: "sì" = "si"; Arabic: vowel signs,
 * tatweel and the variants of alef, ya, ta marbuta and hamza folded; NOT for Japanese and Chinese, where a mark is part of the
 * character); punctuation and symbols become spaces; the spaces collapse (and go away altogether for Japanese and Chinese, which
 * the recognisers space at will). The empty string means "nothing to match".
 */
export function normalizeVoiceTranscript(text: string, lang: VoiceLangId): string {
  if (text.length > TRANSCRIPT_MAX_CHARS) return '';
  let s = text.normalize('NFKC').toLowerCase();
  if (lang === 'ar') s = normalizeArabic(s);
  else if (lang !== 'ja' && lang !== 'zh') s = s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
  s = s.replace(/[\p{P}\p{S}]+/gu, ' ');
  return lang === 'ja' || lang === 'zh' ? s.replace(/\s+/gu, '') : s.replace(/\s+/gu, ' ').trim();
}

const INDEXES = new Map<VoiceLangId, ReadonlyMap<string, VoiceCommandId>>();

function indexOf(lang: VoiceLangId): ReadonlyMap<string, VoiceCommandId> {
  let index = INDEXES.get(lang);
  if (index === undefined) {
    const built = new Map<string, VoiceCommandId>();
    const table = PHRASES[lang];
    for (const id of VOICE_COMMAND_IDS) {
      for (const phrase of table[id]) {
        const key = normalizeVoiceTranscript(phrase, lang);
        if (key !== '' && !built.has(key)) built.set(key, id); // a collision is a bug that the catalogue test catches; the first one wins
      }
    }
    index = built;
    INDEXES.set(lang, index);
  }
  return index;
}

/** The command a transcript is, in `lang`; `null` when it is none. */
export function findVoiceCommand(text: string, lang: VoiceLangId): VoiceCommandId | null {
  const key = normalizeVoiceTranscript(text, lang);
  return key === '' ? null : (indexOf(lang).get(key) ?? null);
}

/** Normalised phrases of `lang` that belong to more than one command (always empty: the catalogue test asserts it). */
export function voicePhraseCollisions(lang: VoiceLangId): string[] {
  const seen = new Map<string, VoiceCommandId>();
  const out: string[] = [];
  for (const id of VOICE_COMMAND_IDS) {
    for (const phrase of PHRASES[lang][id]) {
      const key = normalizeVoiceTranscript(phrase, lang);
      const owner = seen.get(key);
      if (owner !== undefined && owner !== id) out.push(key);
      seen.set(key, id);
    }
  }
  return out;
}

// ---- the controller ---------------------------------------------------------------------------------------------------------------

/** The "You say" banner stays this long. */
export const BANNER_MS = 2_800;
/** An interim result older than this is not a last phrase any more and is dropped when the microphone leaves the air. */
export const INTERIM_FLUSH_MS = 3_000;
/** The "leave?" question waits this long for a "yes"; silence is a "no". */
export const LEAVE_CONFIRM_MS = 10_000;

export type VoiceStatus = 'off' | 'listening' | 'needs-mic' | 'unsupported' | 'error';
/** `ok`: heard and done; `unavailable`: heard, but not offered here (hidden button, feature off, wrong role); `failed`: the action failed; `ask`: waiting for yes/no; `error`: the voice commands stopped (`text` is the failure code). */
export type VoiceBannerTone = 'ok' | 'unavailable' | 'failed' | 'ask' | 'error';

export interface VoiceBanner {
  /** Changes with every banner: the UI keys its live region on it. */
  seq: number;
  /** What was heard (plain text, from the local recogniser), or the failure code for `error`. */
  text: string;
  tone: VoiceBannerTone;
  /** For `error`: the captions' language when the recogniser was running in it, not in the commands' (a failure of THEIR language). */
  detail: string | null;
}

export interface VoiceView {
  enabled: boolean;
  lang: VoiceLangId;
  status: VoiceStatus;
  error: SpeechFailureCode | null;
  /** The language the shared recogniser runs in (`null` while it does not run). */
  engineLang: string | null;
  /** The captions hold the recogniser in another language than the commands': the commands listen in the captions' one. */
  overridden: boolean;
  /** For a fatal error: the language the recogniser was running in when it was not the commands' own (the captions'), else `null`. */
  errorLang: string | null;
  banner: VoiceBanner | null;
  leavePending: boolean;
}

export interface VoiceEnv {
  /** The microphone is on the air (not merely wanted). */
  micOnAir(): boolean;
  /** Whether the command is offered now: button flags, server features, role, state of the thing it acts on. */
  available(id: VoiceCommandId): boolean;
  /** Does it. May reject or throw: the banner then says it failed. Never called for `recognize*`, `leaveConfirm` and `leaveCancel`. */
  run(id: VoiceCommandId): Promise<void> | void;
  /** BCP-47 tag of the user's interface language, to pick the first command language. */
  defaultTag(): string | null;
}

export interface VoiceOptions {
  engine: SpeechEngine;
  env: VoiceEnv;
  sink: (view: VoiceView) => void;
  clock?: SessionClock;
}

export class VoiceCommandController {
  readonly supported: boolean;
  private readonly engine: SpeechEngine;
  private readonly env: VoiceEnv;
  private readonly sink: (view: VoiceView) => void;
  private readonly clock: SessionClock;
  private readonly offState: () => void;
  private sub: SpeechSubscription | null = null;
  private enabled = false;
  private lang: VoiceLangId;
  private error: SpeechFailureCode | null = null;
  private errorLang: string | null = null;
  private lastInterim: { result: SpeechResult; at: number } | null = null;
  private unsupported = false;
  private engineLang: string | null = null;
  private captionsOn = false;
  private banner: VoiceBanner | null = null;
  private seq = 0;
  private bannerTimer: unknown = null;
  private leavePending = false;
  private leaveTimer: unknown = null;
  private disposed = false;
  private last: VoiceView | null = null;

  constructor(options: VoiceOptions) {
    this.engine = options.engine;
    this.env = options.env;
    this.sink = options.sink;
    this.clock = options.clock ?? REAL_CLOCK;
    this.supported = this.engine.supported;
    this.lang = voiceLangOfTag(this.env.defaultTag()) ?? 'en';
    const initial: SpeechEngineState = this.engine.getState();
    this.engineLang = initial.lang;
    this.captionsOn = initial.consumers.includes('captions');
    this.offState = this.engine.onState((s) => {
      this.engineLang = s.lang;
      this.captionsOn = s.consumers.includes('captions');
      this.publish();
    });
    this.publish();
  }

  getView(): VoiceView {
    return this.build();
  }

  /** Turns the voice commands on. Call it from the user's click: a browser may ask for the microphone then. */
  enable(): void {
    if (this.disposed) return;
    if (!this.supported) {
      this.unsupported = true;
      this.publish();
      return;
    }
    this.enabled = true;
    this.error = null;
    this.errorLang = null;
    this.lastInterim = null;
    if (this.banner?.tone === 'error') this.clearBanner();
    this.sync();
  }

  disable(): void {
    if (this.disposed) return;
    this.enabled = false;
    this.error = null;
    this.errorLang = null;
    this.lastInterim = null;
    this.endLeave();
    this.clearBanner();
    this.sync();
  }

  setLanguage(lang: VoiceLangId): void {
    if (this.disposed || lang === this.lang) return;
    this.lang = lang;
    this.sub?.setLanguage(voiceLanguage(lang).tag);
    this.publish();
  }

  /** The microphone went on or off the air (call it on every change of `micOnAir`). */
  micChanged(): void {
    if (!this.disposed) this.sync(true);
  }

  /** The "yes" of the leave question, by button or by voice. */
  confirmLeave(): void {
    if (this.disposed || !this.leavePending) return;
    this.endLeave();
    this.clearBanner();
    this.publish();
    this.perform('leave', null);
  }

  /** The "no" of the leave question, by button, by voice or by silence. */
  cancelLeave(): void {
    if (this.disposed || !this.leavePending) return;
    this.endLeave();
    this.clearBanner();
    this.publish();
  }

  /** Dismisses a banner that stays (an error). */
  dismissBanner(): void {
    if (this.disposed || this.banner === null || this.banner.tone === 'ask') return;
    this.clearBanner();
    this.publish();
  }

  /** Releases the recogniser and every timer. The controller cannot be used afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sub?.release();
    this.sub = null;
    this.offState();
    this.cancelTimer('banner');
    this.cancelTimer('leave');
  }

  // ---- listening ------------------------------------------------------------------------------------------------------------

  /** Subscribes while the commands are on and the microphone is on the air; releases otherwise. */
  private sync(flush = false): void {
    const wanted = this.enabled && this.env.micOnAir();
    if (wanted && this.sub === null) {
      const sub = this.engine.subscribe({
        consumer: 'commands',
        lang: voiceLanguage(this.lang).tag,
        onResult: (r) => {
          this.onResult(r);
        },
        onError: (e) => {
          this.onEngineError(e);
        },
      });
      if (sub.active) this.sub = sub;
      else {
        // the engine handed back an inert handle: this browser cannot recognise speech
        this.enabled = false;
        this.unsupported = true;
      }
    } else if (!wanted && this.sub !== null) {
      // push-to-talk released: the last words are still interim and the recogniser is about to go; they count as final
      if (flush) this.flushInterim();
      this.sub.release();
      this.sub = null;
      this.lastInterim = null;
    }
    this.publish();
  }

  private onEngineError(error: SpeechEngineError): void {
    if (!error.fatal || this.disposed) return;
    // the language the recogniser was running in, when it was not ours: the captions hold it, and it is THEIR language that failed
    const own = voiceLanguage(this.lang).tag;
    const detail = this.engineLang !== null && this.engineLang !== own ? this.engineLang : null;
    this.sub?.release();
    this.sub = null;
    this.lastInterim = null;
    this.enabled = false;
    this.error = error.code;
    this.errorLang = detail;
    this.endLeave();
    this.showBanner(error.code, 'error', true, detail);
  }

  /** Acts on the last interim result as if it were final, when it is fresh. */
  private flushInterim(): void {
    const last = this.lastInterim;
    this.lastInterim = null;
    if (last === null || !this.enabled || this.clock.now() - last.at > INTERIM_FLUSH_MS) return;
    this.handle({ ...last.result, final: true });
  }

  private onResult(result: SpeechResult): void {
    if (this.disposed || !this.enabled) return;
    if (!result.final) {
      this.lastInterim = { result, at: this.clock.now() };
      return;
    }
    this.lastInterim = null;
    this.handle(result);
  }

  private handle(result: SpeechResult): void {
    const lang = voiceLangOfTag(result.lang);
    if (lang === null) return;
    const id = findVoiceCommand(result.text, lang);
    if (id === null) return;
    // "yes" and "no" mean something only while the leave question is open
    if (id === 'leaveConfirm' || id === 'leaveCancel') {
      if (!this.leavePending) return;
      if (id === 'leaveConfirm') this.confirmLeave();
      else this.cancelLeave();
      return;
    }
    if (this.leavePending) return; // the question is open: nothing else is acted on until it is answered
    const recognize = VOICE_RECOGNIZE[id];
    if (recognize !== undefined) {
      this.showBanner(result.text, 'ok');
      this.setLanguage(recognize);
      return;
    }
    if (!this.env.available(id)) {
      this.showBanner(result.text, 'unavailable');
      return;
    }
    if (id === 'leave') {
      this.leavePending = true;
      this.cancelTimer('leave');
      this.leaveTimer = this.clock.setTimeout(() => {
        this.leaveTimer = null;
        this.cancelLeave();
      }, LEAVE_CONFIRM_MS);
      this.showBanner(result.text, 'ask', true);
      return;
    }
    this.showBanner(result.text, 'ok');
    this.perform(id, result.text);
  }

  private perform(id: VoiceCommandId, heard: string | null): void {
    const failed = (): void => {
      if (!this.disposed && heard !== null) this.showBanner(heard, 'failed');
    };
    try {
      const out = this.env.run(id);
      if (out !== undefined) out.then(undefined, failed);
    } catch {
      failed();
    }
  }

  // ---- state ----------------------------------------------------------------------------------------------------------------

  private endLeave(): void {
    this.leavePending = false;
    this.cancelTimer('leave');
  }

  private showBanner(text: string, tone: VoiceBannerTone, persistent = false, detail: string | null = null): void {
    this.cancelTimer('banner');
    const banner: VoiceBanner = { seq: ++this.seq, text, tone, detail };
    this.banner = banner;
    if (!persistent) {
      this.bannerTimer = this.clock.setTimeout(() => {
        this.bannerTimer = null;
        if (this.banner === banner) {
          this.banner = null;
          this.publish();
        }
      }, BANNER_MS);
    }
    this.publish();
  }

  private clearBanner(): void {
    this.cancelTimer('banner');
    this.banner = null;
  }

  private cancelTimer(which: 'banner' | 'leave'): void {
    const timer = which === 'banner' ? this.bannerTimer : this.leaveTimer;
    if (timer === null) return;
    this.clock.clearTimeout(timer);
    if (which === 'banner') this.bannerTimer = null;
    else this.leaveTimer = null;
  }

  private build(): VoiceView {
    const status: VoiceStatus =
      this.error !== null ? 'error' : this.unsupported || !this.supported ? 'unsupported' : !this.enabled ? 'off' : this.sub === null ? 'needs-mic' : 'listening';
    const tag = voiceLanguage(this.lang).tag;
    const overridden = this.captionsOn && this.engineLang !== null && this.engineLang !== tag;
    return { enabled: this.enabled, lang: this.lang, status, error: this.error, engineLang: this.engineLang, overridden, errorLang: this.errorLang, banner: this.banner, leavePending: this.leavePending };
  }

  private publish(): void {
    if (this.disposed) return;
    const view = this.build();
    const last = this.last;
    if (
      last !== null &&
      last.enabled === view.enabled &&
      last.lang === view.lang &&
      last.status === view.status &&
      last.error === view.error &&
      last.engineLang === view.engineLang &&
      last.overridden === view.overridden &&
      last.errorLang === view.errorLang &&
      last.banner === view.banner &&
      last.leavePending === view.leavePending
    ) {
      return;
    }
    this.last = view;
    this.sink(view);
  }
}

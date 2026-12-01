/**
 * The 36 languages and dialects offered for live captions (Web Speech engine), as BCP-47 tags ([05] P5-T13, [02] 5.9
 * "one of the 36 Web Speech language/dialect entries"). The specifications do not carry the catalogue: this one was
 * compiled from two PUBLIC lists of what the browser recogniser accepts, never from another product:
 *
 *   [A] the Web Speech demonstration published by Google for Chrome
 *       (https://www.google.com/intl/en/chrome/demos/speech.html, the `langs` table of its page);
 *   [B] Google Cloud Speech-to-Text "Supported languages"
 *       (https://cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages), the same family of
 *       recognisers that Chrome's `SpeechRecognition` talks to.
 *
 * Each entry names the list(s) that carry its exact tag. The choice of the 36 is editorial: the dialects most used in a
 * meeting (English, Spanish, French, Portuguese, Chinese) next to the widest single languages; the ten languages of the
 * voice commands (P5-T14: en it es fr de pt ru zh ja ar) are all present. Names are never stored here: they come from
 * `Intl.DisplayNames` in the language of the interface. The catalogue is a UI convenience, not a server rule: the hub
 * accepts any well-formed tag (`Config.CaptionLanguages` is empty), and so does this module for a request that carries
 * a tag outside it.
 */
import { BCP47TagMaxLen, BCP47TagPattern } from '../signaling/protocol.gen';

export interface CaptionLanguage {
  /** BCP-47 tag handed to `SpeechRecognition.lang` and sent in `caption.request_start.language` / `SpeechBody.lang`. */
  readonly tag: string;
  /** Lists of the header that carry this exact tag. */
  readonly source: 'A' | 'B' | 'AB';
}

const L = (tag: string, source: CaptionLanguage['source']): CaptionLanguage => ({ tag, source });

export const CAPTION_LANGUAGES: readonly CaptionLanguage[] = Object.freeze([
  L('en-US', 'AB'),
  L('en-GB', 'AB'),
  L('en-AU', 'AB'),
  L('en-CA', 'A'),
  L('en-IN', 'AB'),
  L('es-ES', 'AB'),
  L('es-MX', 'AB'),
  L('es-AR', 'AB'),
  L('fr-FR', 'AB'),
  L('fr-CA', 'B'),
  L('de-DE', 'AB'),
  L('it-IT', 'AB'),
  L('pt-BR', 'AB'),
  L('pt-PT', 'AB'),
  L('nl-NL', 'AB'),
  L('sv-SE', 'AB'),
  L('da-DK', 'AB'),
  L('nb-NO', 'A'),
  L('fi-FI', 'AB'),
  L('pl-PL', 'AB'),
  L('cs-CZ', 'AB'),
  L('ru-RU', 'AB'),
  L('uk-UA', 'AB'),
  L('tr-TR', 'AB'),
  L('el-GR', 'AB'),
  L('ar-SA', 'B'),
  L('hi-IN', 'AB'),
  L('th-TH', 'AB'),
  L('vi-VN', 'AB'),
  L('id-ID', 'AB'),
  L('ja-JP', 'AB'),
  L('ko-KR', 'AB'),
  L('cmn-Hans-CN', 'AB'),
  L('cmn-Hant-TW', 'AB'),
  L('yue-Hant-HK', 'AB'),
  L('ca-ES', 'AB'),
]);

/** Number of entries the specification fixes ([05] P5-T13). */
export const CAPTION_LANGUAGE_COUNT = 36;

const SHAPE = new RegExp(BCP47TagPattern);

/** The TypeScript twin of `IsBCP47Tag` (backend/internal/protocol/payload_helpers.go): shape of a language tag, at most 35 bytes. */
export function isBcp47Tag(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 2 && value.length <= BCP47TagMaxLen && SHAPE.test(value);
}

/** Case-insensitive membership of the catalogue (the hub compares tags the same way). */
export function isCaptionLanguage(tag: string): boolean {
  return CAPTION_LANGUAGES.some((l) => l.tag.toLowerCase() === tag.toLowerCase());
}

/**
 * The catalogue entry that serves a browser language (`navigator.language`): the exact tag, else the first entry that
 * shares the primary subtag (`it` -> `it-IT`, `zh` -> `cmn-Hans-CN` through the alias below), else `null`.
 */
export function matchCaptionLanguage(browserLanguage: string | undefined): string | null {
  if (browserLanguage === undefined || !isBcp47Tag(browserLanguage)) return null;
  const wanted = browserLanguage.toLowerCase();
  const exact = CAPTION_LANGUAGES.find((l) => l.tag.toLowerCase() === wanted);
  if (exact !== undefined) return exact.tag;
  const primary = wanted.split('-')[0] ?? '';
  const alias = primary === 'zh' ? (wanted.includes('tw') || wanted.includes('hant') ? 'cmn-hant-tw' : 'cmn-hans-cn') : null;
  const aliased = alias === null ? undefined : CAPTION_LANGUAGES.find((l) => l.tag.toLowerCase() === alias);
  if (aliased !== undefined) return aliased.tag;
  return CAPTION_LANGUAGES.find((l) => l.tag.toLowerCase().split('-')[0] === primary)?.tag ?? null;
}

export interface CaptionLanguageOption {
  tag: string;
  /** The language name in `uiLanguage` (`Intl.DisplayNames`); the tag itself when the runtime does not know it. */
  label: string;
}

/** Catalogue with names in the interface language, sorted by name (locale-aware). Safe when `Intl.DisplayNames` is missing or throws. */
export function captionLanguageOptions(uiLanguage: string): CaptionLanguageOption[] {
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([uiLanguage], { type: 'language', languageDisplay: 'dialect' });
  } catch {
    names = null;
  }
  const label = (tag: string): string => {
    try {
      const name = names?.of(tag);
      return name !== undefined && name !== '' ? name : tag;
    } catch {
      return tag;
    }
  };
  let collator: Intl.Collator;
  try {
    collator = new Intl.Collator([uiLanguage]);
  } catch {
    collator = new Intl.Collator();
  }
  return CAPTION_LANGUAGES.map((l) => ({ tag: l.tag, label: label(l.tag) })).sort((a, b) => collator.compare(a.label, b.label));
}

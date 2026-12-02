// P5-T29: the 26 translations and English, as shipped in public/lang.
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runLanguages, expectedEntries, variableProblem, variablesOf } from '../../scripts/i18n-extract.mjs';
import { NAMESPACES, SUPPORTED_LANGUAGES, createI18n, directionOf, isRtl, type Namespace } from './index';
import { diskLoader, languagesOnDisk, readCatalog, readLanguage } from '../../scripts/i18n-disk.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const TRANSLATIONS = SUPPORTED_LANGUAGES.filter((language) => language !== 'en');
const BRAND_TERMS = ['Limen', 'Spatium', 'Instrumenta', 'Tabularium', 'Aedes', '#clavis'];

// the tests below read all 27 x 5 catalogs: they are cached by the helper, but under load (the whole suite runs in parallel) they still need room
vi.setConfig({ testTimeout: 60_000 });

/** `expectedEntries` of each language/namespace, computed once. */
const expectedCache = new Map<string, ReturnType<typeof expectedEntries>>();
function expectedFor(language: string, namespace: Namespace): ReturnType<typeof expectedEntries> {
  const id = `${language}/${namespace}`;
  let map = expectedCache.get(id);
  if (map === undefined) {
    map = expectedEntries(readCatalog('en', namespace), language);
    expectedCache.set(id, map);
  }
  return map;
}

/** One run of the whole check, shared by the tests that look at its result. */
let wholeCheck: ReturnType<typeof runLanguages> | undefined;
const checkAll = () => (wholeCheck ??= runLanguages({ root, check: true }));

const created: { dispose(): void }[] = [];
afterEach(() => {
  for (const instance of created.splice(0)) instance.dispose();
});

async function open(language: string, loader = diskLoader()) {
  const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: `?lang=${language}`, languages: [], root: null, loader });
  created.push(i18n);
  await i18n.loadNamespaces(['dialogs', 'tooltips']); // lazily loaded on first use: wait for them
  return { i18n, loader };
}

describe('the shipped languages', () => {
  it('are the directories of public/lang, English and 26 translations, each with the five namespaces', () => {
    expect(languagesOnDisk()).toEqual([...SUPPORTED_LANGUAGES]);
    expect(TRANSLATIONS).toHaveLength(26);
    for (const language of SUPPORTED_LANGUAGES) for (const namespace of NAMESPACES) expect(Object.keys(readCatalog(language, namespace)).length).toBeGreaterThan(0);
  });

  it('pass the whole check: every key present, no stray key, plural categories of the language, variables kept, files normalised', async () => {
    const result = await checkAll();
    expect(result.problems).toEqual([]);
    expect(result.reports.map((report) => report.language)).toEqual([...TRANSLATIONS]);
  });

  it('have the same keys as English in every namespace (plural variants aside)', () => {
    for (const namespace of NAMESPACES) {
      for (const language of TRANSLATIONS) {
        expect([...expectedFor(language, namespace).keys()].sort(), `${language}/${namespace}`).toEqual(Object.keys(readCatalog(language, namespace)).sort());
      }
    }
  });

  it('have no TODO entry left: every namespace of every language is translated', async () => {
    const { reports, todo } = await checkAll();
    expect(todo).toBe(0);
    for (const report of reports) for (const namespace of NAMESPACES) expect(report.namespaces[namespace]?.todo, `${report.language}/${namespace}`).toBe(0);
  });

  it('keep every {{variable}} of the English text, in every translated entry', () => {
    for (const namespace of NAMESPACES) {
      for (const language of TRANSLATIONS) {
        const expected = expectedFor(language, namespace);
        for (const [key, value] of Object.entries(readCatalog(language, namespace))) {
          if (value === '') continue;
          const source = expected.get(key);
          expect(source, `${language}/${namespace}: ${key}`).toBeDefined();
          expect(variableProblem(value, source?.source ?? '', source?.category ?? null, language, source?.ordinal ?? false), `${language}/${namespace}: ${key}`).toBeNull();
        }
      }
    }
  });

  it('never translate the brand terms and never lose the #clavis', () => {
    for (const namespace of NAMESPACES) {
      for (const language of TRANSLATIONS) {
        const expected = expectedFor(language, namespace);
        for (const [key, value] of Object.entries(readCatalog(language, namespace))) {
          if (value === '') continue;
          const source = expected.get(key)?.source ?? key;
          for (const term of BRAND_TERMS) if (source.includes(term)) expect(value, `${language}/${namespace}: ${key}`).toContain(term);
        }
      }
    }
  });

  it('never carry markup or the placeholder shapes of a machine translation (a tag is allowed where the English text has the same one, e.g. <host>)', () => {
    const tags = (text: string): string[] => text.match(/<\/?[a-z][^>]*>/gi) ?? [];
    for (const language of TRANSLATIONS) {
      for (const namespace of NAMESPACES) {
        const expected = expectedFor(language, namespace);
        for (const [key, value] of Object.entries(readCatalog(language, namespace))) {
          const where = `${language}/${namespace}: ${key}`;
          expect(value, where).not.toMatch(/\bTODO\b|\{ \{|\} \}|\{\{\{/);
          const allowed = tags(expected.get(key)?.source ?? key).sort();
          expect(tags(value).sort(), where).toEqual(allowed);
        }
      }
    }
  });
});

describe('plural forms', () => {
  it('carry exactly the Intl.PluralRules categories of each language, for every counted string', () => {
    for (const language of TRANSLATIONS) {
      const categories = [...new Intl.PluralRules(language).resolvedOptions().pluralCategories].sort();
      for (const namespace of NAMESPACES) {
        const entries = readCatalog(language, namespace);
        const bases = new Set(Object.keys(entries).filter((key) => /_(zero|one|two|few|many|other)$/.test(key)).map((key) => key.replace(/_[a-z]+$/, '')));
        for (const base of bases) {
          const present = Object.keys(entries).filter((key) => key.startsWith(`${base}_`) && /_(zero|one|two|few|many|other)$/.test(key) && key.slice(0, key.lastIndexOf('_')) === base).map((key) => key.slice(key.lastIndexOf('_') + 1)).sort();
          expect(present, `${language}/${namespace}: ${base}`).toEqual(categories);
        }
      }
    }
    expect(new Intl.PluralRules('ar').resolvedOptions().pluralCategories).toHaveLength(6);
  });

  it('every counted English string of the sources is a plural base in every language', () => {
    const bases = ['{{count}} votes', '{{count}} polls', 'Not delivered to {{count}} participants'];
    for (const language of TRANSLATIONS) {
      expect(Object.keys(readCatalog(language, 'labels')), language).not.toContain('{{count}} votes');
      for (const base of bases.slice(0, 2)) expect(Object.keys(readCatalog(language, 'labels')).some((key) => key.startsWith(`${base}_`)), `${language}: ${base}`).toBe(true);
      expect(Object.keys(readCatalog(language, 'toasts')).some((key) => key.startsWith(`${bases[2] ?? ''}_`)), language).toBe(true);
    }
  });

  it('choose the right form at run time: Russian, Polish, Arabic, Serbian, Japanese, French, German', async () => {
    const forms = async (language: string, counts: number[]) => {
      const { i18n } = await open(language);
      return counts.map((count) => i18n.t('{{count}} votes', { ns: 'labels', count }));
    };
    expect(await forms('ru', [1, 2, 5, 11, 21, 22, 25])).toEqual(['1 голос', '2 голоса', '5 голосов', '11 голосов', '21 голос', '22 голоса', '25 голосов']);
    expect(await forms('pl', [1, 2, 5, 12, 22])).toEqual(['1 głos', '2 głosy', '5 głosów', '12 głosów', '22 głosy']);
    expect(await forms('uk', [1, 3, 5, 21])).toEqual(['1 голос', '3 голоси', '5 голосів', '21 голос']);
    expect(await forms('sr', [1, 2, 5, 21])).toEqual(['1 глас', '2 гласа', '5 гласова', '21 глас']);
    expect(await forms('ar', [0, 1, 2, 3, 10, 11, 100])).toEqual(['0 أصوات', 'صوت واحد', 'صوتان', '3 أصوات', '10 أصوات', '11 صوتًا', '100 صوت']);
    expect(await forms('ja', [0, 1, 7])).toEqual(['0 票', '1 票', '7 票']);
    expect(await forms('de', [1, 2])).toEqual(['1 Stimme', '2 Stimmen']);
    expect(await forms('fr', [1, 2, 1_000_000])).toEqual(['1 vote', '2 votes', '1000000 de votes']);
  });

  it('give the time-limit presets of the customize page their plural forms (1 hour, 2 hours; ar: dual)', async () => {
    const forms = async (language: string, key: string, counts: number[]) => {
      const { i18n } = await open(language);
      return counts.map((count) => i18n.t(key, { ns: 'labels', count }));
    };
    expect(await forms('en', '{{count}} hours', [1, 2])).toEqual(['1 hour', '2 hours']);
    expect(await forms('de', '{{count}} minutes', [1, 15])).toEqual(['1 Minute', '15 Minuten']);
    expect(await forms('ar', '{{count}} hours', [1, 2, 3, 11])).toEqual(['ساعة واحدة', 'ساعتان', '3 ساعات', '11 ساعة']);
    expect(await forms('fr', '{{count}} hours', [1, 2])).toEqual(['1 heure', '2 heures']);
  });

  it('keep the minutes of the lock-out message in the right form too', async () => {
    const { i18n } = await open('ru');
    const key = 'Too many wrong passwords. Try again in {{count}} minute.';
    expect([1, 2, 5].map((count) => i18n.t(key, { ns: 'dialogs', count }))).toEqual([
      'Слишком много неверных паролей. Повторите через 1 минуту.',
      'Слишком много неверных паролей. Повторите через 2 минуты.',
      'Слишком много неверных паролей. Повторите через 5 минут.',
    ]);
  });
});

describe('interpolation and fallback in real languages', () => {
  it('fills the variables of translated strings', async () => {
    const { i18n } = await open('de');
    expect(i18n.t('Ban {{name}}?', { ns: 'dialogs', vars: { name: 'Ada' } })).toBe('Ada sperren?');
    expect(i18n.t('{{k}} of {{n}} connections go through the TURN relay.', { ns: 'tooltips', vars: { k: 2, n: 5 } })).toBe('2 von 5 Verbindungen laufen über das TURN-Relay.');
    const hi = await open('hi');
    expect(hi.i18n.t('{{k}} of {{n}} connections go through the TURN relay.', { ns: 'tooltips', vars: { k: 2, n: 5 } })).toBe('5 में से 2 कनेक्शन TURN रिले से होकर जाते हैं।');
  });

  it('shows the English text for an entry that is still a TODO (an empty value), and the translation for the rest', async () => {
    // a synthetic catalog: the test must not depend on which real entries happen to be untranslated
    const loader = (language: string, namespace: Namespace): Promise<unknown> =>
      Promise.resolve(language === 'de' && namespace === 'labels' ? { 'Hello {{name}}': '', 'Goodbye': 'Tschüss' } : readCatalog(language === 'de' ? 'en' : language, namespace));
    const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: '?lang=de', languages: [], root: null, loader });
    created.push(i18n);
    expect(i18n.t('Hello {{name}}', { ns: 'labels', vars: { name: 'Ada' } })).toBe('Hello Ada');
    expect(i18n.has('Hello {{name}}', 'labels')).toBe(false);
    expect(i18n.t('Goodbye', { ns: 'labels' })).toBe('Tschüss');
    expect(i18n.has('Goodbye', 'labels')).toBe(true);
  });

  it('translates a real German entry', async () => {
    const { i18n } = await open('de');
    expect(i18n.t('Mute microphone', { ns: 'tooltips' })).toBe('Mikrofon stummschalten');
  });

  it('an error code that a language has not translated yet (an empty entry, or none) falls back to the English message', async () => {
    const english = readCatalog('en', 'toasts');
    const loader = (language: string, namespace: Namespace): Promise<unknown> => {
      if (language === 'ja' && namespace === 'toasts') return Promise.resolve({ 'error.room.full': '', 'error.room.locked': 'ロック中' });
      return Promise.resolve(readCatalog(language === 'ja' ? 'en' : language, namespace));
    };
    const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: '?lang=ja', languages: [], root: null, loader });
    created.push(i18n);
    expect(i18n.t('error.room.locked', { ns: 'toasts' })).toBe('ロック中');
    expect(i18n.t('error.room.full', { ns: 'toasts' })).toBe(english['error.room.full']);
    expect(i18n.t('error.room.banned', { ns: 'toasts' })).toBe(english['error.room.banned']);
  });

  it('translates the server error codes of every language (they are the messages people actually see)', () => {
    const english = readCatalog('en', 'toasts');
    for (const language of TRANSLATIONS) {
      const entries = readCatalog(language, 'toasts');
      for (const code of Object.keys(english).filter((key) => key.startsWith('error.'))) expect(entries[code], `${language}: ${code}`).not.toBe('');
    }
  });

  it('loads a language lazily: nothing of it is requested before it is chosen', async () => {
    const loader = diskLoader();
    const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: '?lang=en', languages: [], root: null, loader });
    created.push(i18n);
    expect(loader.requests.every((request) => request.startsWith('en/'))).toBe(true);
    await i18n.changeLanguage('ru');
    expect(loader.requests.filter((request) => request.startsWith('ru/')).sort()).toEqual(['ru/buttons', 'ru/labels', 'ru/toasts']);
    expect(i18n.t('Close', { ns: 'buttons' })).toBe('Закрыть');
    expect(loader.requests.some((request) => request.startsWith('ar/'))).toBe(false);
  });
});

describe('right-to-left languages', () => {
  it('are exactly Arabic, Persian and Urdu: the document direction follows the language', async () => {
    expect(SUPPORTED_LANGUAGES.filter((language) => isRtl(language))).toEqual(['ar', 'fa', 'ur']);
    for (const language of SUPPORTED_LANGUAGES) {
      const root = document.createElement('html');
      const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: `?lang=${language}`, languages: [], root, loader: diskLoader() });
      created.push(i18n);
      expect(root.getAttribute('lang'), language).toBe(language);
      expect(root.getAttribute('dir'), language).toBe(['ar', 'fa', 'ur'].includes(language) ? 'rtl' : 'ltr');
      expect(i18n.dir).toBe(directionOf(language));
    }
  });

  it('flips back to left-to-right when the language changes', async () => {
    const root = document.createElement('html');
    const i18n = await createI18n({ supported: SUPPORTED_LANGUAGES, storage: null, search: '?lang=ar', languages: [], root, loader: diskLoader() });
    created.push(i18n);
    expect(root.getAttribute('dir')).toBe('rtl');
    await i18n.changeLanguage('de');
    expect(root.getAttribute('dir')).toBe('ltr');
    await i18n.changeLanguage('fa');
    expect(root.getAttribute('dir')).toBe('rtl');
  });
});

describe('long German strings in the dock', () => {
  it('stay within a length the dock tooltips can wrap (no key more than three times its English text)', () => {
    const english = readLanguage('en');
    for (const namespace of ['tooltips', 'buttons'] as Namespace[]) {
      for (const [key, value] of Object.entries(readCatalog('de', namespace))) {
        const source = english[namespace]?.[key] ?? key;
        expect(value.length, `de/${namespace}: ${key}`).toBeLessThanOrEqual(source.length * 3 + 8);
      }
    }
  });
});

describe('the checker helpers', () => {
  it('read the variable names, with or without a formatter', () => {
    expect(variablesOf('{{count}} of {{ n, number }} for {{name}} and {{name}}')).toEqual(['count', 'n', 'name']);
    expect(variablesOf('no variables')).toEqual([]);
  });

  it('accept the number left out of a one-integer form, and nothing else', () => {
    expect(variableProblem('صوت واحد', '{{count}} votes', 'one', 'ar')).toBeNull();
    expect(variableProblem('صوت واحد', '{{count}} votes', 'few', 'ar')).toMatch(/missing \{\{count\}\}/);
    expect(variableProblem('Ada {{nom}}', 'Ban {{name}}?', null)).toMatch(/missing \{\{name\}\}, unexpected \{\{nom\}\}/);
    expect(variableProblem('Ban {{name}}?', 'Ban {{name}}?', null)).toBeNull();
  });
});

describe('terminology', () => {
  /** Keys that exist in several namespaces with the same English text, and why their translations may still differ. */
  const CONTEXT_DEPENDENT = new Set(['Camera off', 'Camera on', 'Microphone muted', 'Microphone off', 'Microphone on', 'Hand raised', 'A participant', 'Frame', 'Disconnected', 'Sign in', 'Recording']);

  it('one English text has one translation in every namespace, except the state texts that read differently as a toast', () => {
    const owners = new Map<string, Namespace[]>();
    for (const namespace of NAMESPACES) for (const key of Object.keys(readCatalog('en', namespace))) owners.set(key, [...(owners.get(key) ?? []), namespace]);
    const offenders: string[] = [];
    for (const [key, namespaces] of owners) {
      if (namespaces.length < 2 || CONTEXT_DEPENDENT.has(key)) continue;
      for (const language of TRANSLATIONS) {
        const values = new Set(namespaces.map((namespace) => readCatalog(language, namespace)[key]));
        if (values.size > 1) offenders.push(`${language}: ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /** The glossary word of a language for lobby, presenter and host is the one of its canonical short key, in every longer text. */
  const GLOSSARY: ReadonlyArray<{ term: string; namespace: Namespace; key: string; pattern: RegExp; exempt: readonly string[] }> = [
    // an inflected language bends the word (ru: "зал ожидания" -> "в зале ожидания"), so those are compared by hand; Arabic joins the article
    { term: 'lobby', namespace: 'buttons', key: 'Lobby', pattern: /lobby/i, exempt: ['ru', 'uk'] },
    { term: 'presenter', namespace: 'labels', key: 'Presenter', pattern: /presenter/i, exempt: ['sw'] },
    { term: 'host', namespace: 'labels', key: 'Host', pattern: /\bhost\b/i, exempt: ['ar'] },
  ];

  it('uses one word for lobby, presenter and host in every namespace of a language', () => {
    const offenders: string[] = [];
    for (const { term, namespace: ownNamespace, key: ownKey, pattern, exempt } of GLOSSARY) {
      for (const language of TRANSLATIONS) {
        if (exempt.includes(language)) continue;
        const word = readCatalog(language, ownNamespace)[ownKey] ?? '';
        const letters = Array.from(word);
        const stem = letters.slice(0, Math.max(2, Math.ceil(letters.length * 0.6))).join('').toLowerCase();
        for (const namespace of NAMESPACES) {
          for (const [key, value] of Object.entries(readCatalog('en', namespace))) {
            if (!pattern.test(key) || /<host>|host name/.test(key) || (namespace === ownNamespace && key === ownKey) || /_(zero|one|two|few|many|other)$/.test(key)) continue;
            const translated = (readCatalog(language, namespace)[key] ?? '').toLowerCase();
            if (!translated.includes(stem)) offenders.push(`${language} ${term} "${word}": ${namespace}: ${value.slice(0, 40)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('sentences that the code used to build from pieces', () => {
  const SENTENCES: ReadonlyArray<[string, string[]]> = [
    ['The room {{slug}} has not started yet. You will join as soon as it opens.', ['slug']],
    ['Try again in {{time}}', ['time']],
    ['Hold {{key}} or press and hold the microphone button to talk; release to mute again.', ['key']],
    ['Background {{colour}}', ['colour']],
    ['Temperature {{value}}, precise', ['value']],
    ['Temperature {{value}}, balanced', ['value']],
    ['Temperature {{value}}, creative', ['value']],
    ['AI · {{provider}}', ['provider']],
    ['discovered · cached', []],
    ['static · cached', []],
  ];
  const FRAGMENTS = ['The room', 'has not started yet. You will join as soon as it opens.', 'Try again in', 'Hold', 'or press and hold the microphone button to talk; release to mute again.', 'Temperature {{value}}, {{word}}', 'precise', 'balanced', 'creative', 'cached', 'AI'];

  it('are whole keys with their variables in English and in every language, and the old fragments are gone', () => {
    const english = readCatalog('en', 'labels');
    for (const [key, variables] of SENTENCES) {
      expect(english[key], key).toBe(key);
      expect(variablesOf(key)).toEqual(variables);
      for (const language of TRANSLATIONS) {
        const value = readCatalog(language, 'labels')[key];
        expect(value, `${language}: ${key}`).toBeTruthy();
        expect(variablesOf(value ?? ''), `${language}: ${key}`).toEqual(variables);
      }
    }
    for (const fragment of FRAGMENTS) for (const language of SUPPORTED_LANGUAGES) expect(Object.keys(readCatalog(language, 'labels')), `${language}: ${fragment}`).not.toContain(fragment);
  });

  it('let a language reorder the pieces: Japanese and Korean put the clock before the verb, Persian and Urdu after the number', () => {
    expect(readCatalog('ja', 'labels')['Try again in {{time}}']).toBe('{{time}} 後に再試行してください');
    expect(readCatalog('ko', 'labels')['Try again in {{time}}']).toBe('{{time}} 후에 다시 시도하세요');
    expect(readCatalog('fa', 'labels')['Try again in {{time}}']?.startsWith('{{time}}')).toBe(true);
    expect(readCatalog('de', 'labels')['Try again in {{time}}']).toBe('Erneut versuchen in {{time}}');
  });

  it('translate the temperature word with the rest of the sentence in every language', () => {
    for (const language of TRANSLATIONS) {
      expect(readCatalog(language, 'labels')['Temperature'], language).not.toBe('Temperature');
      expect(readCatalog(language, 'labels')['Temperature {{value}}, precise'], language).not.toContain('Temperature');
    }
  });
});

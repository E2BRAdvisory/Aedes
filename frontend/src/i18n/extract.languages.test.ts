// P5-T29: `i18n-extract.mjs --all-languages` on throw-away projects.
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { coversOneInteger, expectedEntries, formatReports, listLanguages, runLanguages, scanSource, variableProblem } from '../../scripts/i18n-extract.mjs';

const script = path.resolve(import.meta.dirname, '../../scripts/i18n-extract.mjs');
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const json = (entries: Record<string, string>): string => `${JSON.stringify(Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), null, 2)}\n`;

const ENGLISH = {
  Close: 'Close',
  'Ban {{name}}?': 'Ban {{name}}?',
  '{{count}} votes_one': '{{count}} vote',
  '{{count}} votes_other': '{{count}} votes',
  'error.room.full': 'This room is full.',
};

/** Project with English (all five namespaces, the same entries in labels) and the given files of other languages. */
async function project(files: Record<string, Record<string, string> | string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'aedes-i18n-lang-'));
  temporary.push(root);
  const write = async (rel: string, text: string) => {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  };
  for (const ns of ['tooltips', 'buttons', 'labels', 'dialogs', 'toasts']) await write(`public/lang/en/${ns}.json`, json(ns === 'labels' ? ENGLISH : {}));
  for (const [rel, content] of Object.entries(files)) await write(rel, typeof content === 'string' ? content : json(content));
  return root;
}

const GOOD_DE = { Close: 'Schließen', 'Ban {{name}}?': '{{name}} sperren?', '{{count}} votes_one': '{{count}} Stimme', '{{count}} votes_other': '{{count}} Stimmen', 'error.room.full': '' };
const emptyNs = (language: string) => Object.fromEntries(['tooltips', 'buttons', 'dialogs', 'toasts'].map((ns) => [`public/lang/${language}/${ns}.json`, {}]));

describe('scanSource and tNode', () => {
  it('reads the key and the namespace of tNode(t, key, options, nodes) like those of t()', () => {
    const { found, problems } = scanSource(
      `const a = tNode(t, 'Try again in {{time}}', {}, { time: x });
       const b = tNode(t, 'Hold {{key}} to talk', { ns: 'buttons' }, { key: y });`,
      'src/features/x/X.tsx',
    );
    expect(problems).toEqual([]);
    expect(found.map(({ key, ns }) => [key, ns])).toEqual([
      ['Try again in {{time}}', 'labels'],
      ['Hold {{key}} to talk', 'buttons'],
    ]);
  });
});

describe('expectedEntries', () => {
  it('maps a plural string to the categories of the language and drops the English variants', () => {
    expect([...expectedEntries(ENGLISH, 'ru').keys()]).toEqual(['Close', 'Ban {{name}}?', 'error.room.full', '{{count}} votes_one', '{{count}} votes_few', '{{count}} votes_many', '{{count}} votes_other']);
    expect([...expectedEntries(ENGLISH, 'ja').keys()].filter((key) => key.startsWith('{{count}}'))).toEqual(['{{count}} votes_other']);
    expect([...expectedEntries(ENGLISH, 'ar').keys()].filter((key) => key.startsWith('{{count}}'))).toHaveLength(6);
  });

  it('compares a plural variant with the English plural text, the others with their own value', () => {
    const map = expectedEntries(ENGLISH, 'de');
    expect(map.get('{{count}} votes_one')).toEqual({ source: '{{count}} votes', category: 'one', ordinal: false });
    expect(map.get('error.room.full')).toEqual({ source: 'This room is full.', category: null, ordinal: false });
  });
});

describe('runLanguages (check)', () => {
  it('passes a complete language and counts its TODO entries', async () => {
    const root = await project({ 'public/lang/de/labels.json': GOOD_DE, ...emptyNs('de') });
    const result = await runLanguages({ root, check: true });
    expect(result.problems).toEqual([]);
    expect(result.todo).toBe(1);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.language).toBe('de');
    expect(result.reports[0]?.namespaces['labels']).toEqual({ total: 5, todo: 1 });
    expect(result.reports[0]?.namespaces['buttons']).toEqual({ total: 0, todo: 0 });
    expect(formatReports(result.reports).at(-1)).toBe('  total TODO: 1 of 5 entries in 1 language(s)');
  });

  it('reports a missing file, a missing key, a stray key and a plural category the language does not have', async () => {
    const root = await project({
      'public/lang/de/labels.json': { Close: 'Schließen', 'Ban {{name}}?': '{{name}} sperren?', '{{count}} votes_one': '{{count}} Stimme', '{{count}} votes_few': '{{count}} Stimmen', Stray: 'x' },
      ...emptyNs('de'),
      'public/lang/fr/labels.json': GOOD_DE,
    });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems.some((p) => p.startsWith('public/lang/fr/buttons.json: file is missing'))).toBe(true);
    expect(problems.some((p) => /de\/labels\.json: 2 missing key\(s\)/.test(p) && p.includes('error.room.full') && p.includes('{{count}} votes_other'))).toBe(true);
    expect(problems.some((p) => /de\/labels\.json: 2 unexpected key\(s\)/.test(p) && p.includes('Stray') && p.includes('{{count}} votes_few'))).toBe(true);
  });

  it('rejects a translation that loses, renames or adds a variable, and a blank value', async () => {
    const root = await project({
      'public/lang/de/labels.json': { ...GOOD_DE, 'Ban {{name}}?': 'Sperre {{nom}}?', '{{count}} votes_other': '{{count}} Stimmen {{extra}}', Close: '   ' },
      ...emptyNs('de'),
    });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"Ban {{name}}?": variables differ from the English text (missing {{name}}, unexpected {{nom}})'),
        expect.stringContaining('"{{count}} votes_other": variables differ from the English text (unexpected {{extra}})'),
        expect.stringContaining('the value of "Close" is blank'),
      ]),
    );
  });

  it('lets the number out of the one form of a language (Arabic: "one vote") but not out of the other forms', async () => {
    const ar = { Close: 'إغلاق', 'Ban {{name}}?': 'حظر {{name}}؟', 'error.room.full': '', '{{count}} votes_zero': '{{count}} أصوات', '{{count}} votes_one': 'صوت واحد', '{{count}} votes_two': 'صوتان', '{{count}} votes_few': '{{count}} أصوات', '{{count}} votes_many': '{{count}} صوتًا', '{{count}} votes_other': 'أصوات' };
    const root = await project({ 'public/lang/ar/labels.json': ar, ...emptyNs('ar') });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"{{count}} votes_other": variables differ from the English text (missing {{count}})');
  });

  it('wants normalised files: sorted keys, one per line, final newline', async () => {
    const root = await project({ 'public/lang/de/labels.json': JSON.stringify(GOOD_DE), ...emptyNs('de') });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems).toEqual([expect.stringContaining('de/labels.json: not normalised')]);
  });

  it('fails on a broken JSON file without touching it, and on a language tag that is not one', async () => {
    const root = await project({ 'public/lang/de/labels.json': '{ <<<<<<< HEAD', ...emptyNs('de'), 'public/lang/not a lang/labels.json': {} });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems.some((p) => p.includes('de/labels.json: invalid JSON'))).toBe(true);
    expect(problems.some((p) => p === 'public/lang/not a lang: not a language tag')).toBe(true);
    expect(await readFile(path.join(root, 'public/lang/de/labels.json'), 'utf8')).toBe('{ <<<<<<< HEAD');
  });

  it('bounds the TODO count with --max-todo', async () => {
    const root = await project({ 'public/lang/de/labels.json': GOOD_DE, ...emptyNs('de') });
    expect((await runLanguages({ root, check: true, maxTodo: 1 })).ok).toBe(true);
    const over = await runLanguages({ root, check: true, maxTodo: 0 });
    expect(over.problems).toEqual(['1 untranslated entries exceed --max-todo 0']);
  });
});

describe('runLanguages (sync)', () => {
  it('creates the files of a new language and adds every missing key as an empty TODO, never touching a translation', async () => {
    const root = await project({ 'public/lang/de/labels.json': { Close: 'Schließen' }, 'public/lang/ru/labels.json': {} });
    expect(await listLanguages(root)).toEqual(['de', 'en', 'ru']);
    const first = await runLanguages({ root });
    expect(first.written.length).toBeGreaterThan(0);
    const de = JSON.parse(await readFile(path.join(root, 'public/lang/de/labels.json'), 'utf8')) as Record<string, string>;
    expect(de).toEqual({ Close: 'Schließen', 'Ban {{name}}?': '', 'error.room.full': '', '{{count}} votes_one': '', '{{count}} votes_other': '' });
    const ru = JSON.parse(await readFile(path.join(root, 'public/lang/ru/labels.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(ru)).toContain('{{count}} votes_few');
    expect((await runLanguages({ root, check: true })).problems).toEqual([]);
    expect((await runLanguages({ root })).written).toEqual([]); // idempotent
  });
});

describe('coversOneInteger and the optional {{count}}', () => {
  it('knows which plural categories stand for one single integer', () => {
    expect(coversOneInteger('en', 'one')).toBe(true);
    expect(coversOneInteger('de', 'one')).toBe(true);
    expect(coversOneInteger('ar', 'zero')).toBe(true);
    expect(coversOneInteger('ar', 'two')).toBe(true);
    expect(coversOneInteger('ar', 'few')).toBe(false); // 3..10
    expect(coversOneInteger('fr', 'one')).toBe(false); // 0 and 1
    expect(coversOneInteger('hi', 'one')).toBe(false); // 0 and 1
    expect(coversOneInteger('ru', 'one')).toBe(false); // 1, 21, 31, ...
    expect(coversOneInteger('pl', 'one')).toBe(true); // only 1
    expect(coversOneInteger('ja', 'other')).toBe(false);
  });

  it('lets {{count}} out of a one-integer form only', () => {
    const source = '{{count}} votes';
    expect(variableProblem('eine Stimme', source, 'one', 'de')).toBeNull();
    expect(variableProblem('صوت واحد', source, 'one', 'ar')).toBeNull();
    expect(variableProblem('صوتان', source, 'two', 'ar')).toBeNull();
    // 21 voices, 0 or 1 voice are shown with the number
    expect(variableProblem('голос', source, 'one', 'ru')).toMatch(/missing \{\{count\}\}/);
    expect(variableProblem('un vote', source, 'one', 'fr')).toMatch(/missing \{\{count\}\}/);
    expect(variableProblem('एक वोट', source, 'one', 'hi')).toMatch(/missing \{\{count\}\}/);
    expect(variableProblem('votes', source, 'other', 'de')).toMatch(/missing \{\{count\}\}/);
    // without a language the number is always required
    expect(variableProblem('eine Stimme', source, 'one')).toMatch(/missing \{\{count\}\}/);
  });

  it('fails the check on a Russian "one" form without the number', async () => {
    const ru = { Close: 'Закрыть', 'Ban {{name}}?': 'Заблокировать {{name}}?', 'error.room.full': '', '{{count}} votes_one': 'голос', '{{count}} votes_few': '{{count}} голоса', '{{count}} votes_many': '{{count}} голосов', '{{count}} votes_other': '{{count}} голоса' };
    const root = await project({ 'public/lang/ru/labels.json': ru, ...emptyNs('ru') });
    const { problems } = await runLanguages({ root, check: true });
    expect(problems).toEqual([expect.stringContaining('"{{count}} votes_one": variables differ from the English text (missing {{count}})')]);
  });
});

describe('the command line', () => {
  it('prints the TODO count per language and exits 0 on a good project, 1 on a bad one', async () => {
    const good = await project({ 'public/lang/de/labels.json': GOOD_DE, ...emptyNs('de') });
    const ok = spawnSync(process.execPath, [script, '--root', good, '--check', '--all-languages'], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('de   80.0% translated, TODO    1');
    expect(ok.stdout).toContain('total TODO: 1 of 5 entries in 1 language(s)');
    expect(ok.stdout).toContain('keys complete and files normalised in 2 languages');

    const limit = spawnSync(process.execPath, [script, '--root', good, '--check', '--all-languages', '--max-todo', '0'], { encoding: 'utf8' });
    expect(limit.status).toBe(1);
    expect(limit.stderr).toContain('exceed --max-todo 0');

    const bad = await project({ 'public/lang/de/labels.json': { Close: 'x' }, ...emptyNs('de') });
    expect(spawnSync(process.execPath, [script, '--root', bad, '--check', '--all-languages'], { encoding: 'utf8' }).status).toBe(1);
    // without the flag the other languages are not looked at
    expect(spawnSync(process.execPath, [script, '--root', bad, '--check'], { encoding: 'utf8' }).status).toBe(0);
  }, 60_000);
});

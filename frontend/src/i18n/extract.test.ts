import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_NAMESPACE as SCRIPT_DEFAULT_NAMESPACE, NAMESPACES as SCRIPT_NAMESPACES, canonicalJson, hasKeyOrPlurals, isExtractable, parseNamespaceFile, run, scanSource } from '../../scripts/i18n-extract.mjs';
import { DEFAULT_NAMESPACE, NAMESPACES } from './index';

const frontendRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(frontendRoot, 'scripts/i18n-extract.mjs');

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A throw-away frontend directory: `src/**` sources and `public/lang/en/*.json` files given as text. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'aedes-i18n-'));
  temporary.push(root);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

const read = (root: string, rel: string) => readFile(path.join(root, rel), 'utf8');

describe('scanSource', () => {
  it('finds t() calls with their namespace, default namespace labels', () => {
    const { found, problems } = scanSource(
      `const a = t('Mute microphone', { ns: 'buttons' });
       const b = i18n.t("Join room");
       const c = t(\`Leave\`, { ns: 'dialogs', count: 2 });
       const d = t('Greeting {{name}}', { name, ns: 'toasts' });`,
      'src/features/x/X.ts',
    );
    expect(problems).toEqual([]);
    expect(found.map(({ key, ns, line }) => [key, ns, line])).toEqual([
      ['Mute microphone', 'buttons', 1],
      ['Join room', 'labels', 2],
      ['Leave', 'dialogs', 3],
      ['Greeting {{name}}', 'toasts', 4],
    ]);
  });

  it('reads JSX files and ignores comments, strings and text that merely look like calls', () => {
    const { found } = scanSource(
      `// t('in a line comment')
       /* t('in a block comment') */
       export function X() {
         const s = "t('inside a string')";
         return <p title={t('Real key', { ns: 'tooltips' })}>Don't {t('Another')} format('nope')</p>;
       }`,
      'src/features/x/X.tsx',
    );
    expect(found.map((f) => f.key)).toEqual(['Real key', 'Another']);
  });

  it('does not take identifiers that merely end in t for the translation function', () => {
    const { found, warnings } = scanSource(`format('a'); split('b'); obj.assert('c'); cart('d');`, 'src/a.ts');
    expect(found).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('extracts both branches of a conditional, through parentheses and casts, in the namespace of the call', () => {
    const { found, warnings, problems } = scanSource(
      `export const a = t(ok ? 'Yes' : 'No', { ns: 'buttons' });
       export const b = t((muted ? 'Unmute' : unmuted ? 'Mute' : 'Toggle') as string);
       export const c = t(flag ? 'Only literal' : dynamicKey, { ns: 'toasts' });`,
      'src/features/x/X.ts',
    );
    expect(problems).toEqual([]);
    expect(found.map(({ key, ns }) => [key, ns])).toEqual([
      ['Yes', 'buttons'],
      ['No', 'buttons'],
      ['Unmute', 'labels'],
      ['Mute', 'labels'],
      ['Toggle', 'labels'],
      ['Only literal', 'toasts'],
    ]);
    expect(warnings).toEqual([expect.stringContaining('only its literal branches are')]);
  });

  it('does not look at options for variables: vars and count never confuse the namespace', () => {
    const { found, problems } = scanSource(`t('{{ns}} items', { vars: { ns: 'x' }, count: 2, ns: 'dialogs' });`, 'src/a.ts');
    expect(problems).toEqual([]);
    expect(found.map(({ key, ns }) => [key, ns])).toEqual([['{{ns}} items', 'dialogs']]);
  });

  it('reports unknown namespaces, non-literal ns and empty keys as problems', () => {
    const { found, problems } = scanSource(`t('A', { ns: 'nope' }); t('B', { ns: space }); t('C', { ns }); t('');`, 'src/a.ts');
    expect(found).toEqual([]);
    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain('unknown namespace "nope"');
    expect(problems[1]).toContain('must be a string literal');
    expect(problems[3]).toContain('empty i18n key');
  });

  it('warns about dynamic keys and non-literal options, except inside src/i18n', () => {
    const outside = scanSource(`t(key); t(\`a \${b}\`); t('K', opts);`, 'src/features/a.ts');
    expect(outside.warnings).toHaveLength(3);
    expect(outside.found.map((f) => [f.key, f.ns])).toEqual([['K', 'labels']]);
    expect(outside.problems).toEqual([]);
    expect(scanSource(`t(key);`, 'src/i18n/index.ts').warnings).toEqual([]);
  });

  it('only considers non-test sources under src/', () => {
    expect(isExtractable('src/features/a/A.tsx')).toBe(true);
    expect(isExtractable('src/core/x.ts')).toBe(true);
    expect(isExtractable('src/features/a/A.test.tsx')).toBe(false);
    expect(isExtractable('src/core/signaling/protocol.d.ts')).toBe(false);
    expect(isExtractable('tools/x.ts')).toBe(false);
    expect(isExtractable('scripts/i18n-extract.mjs')).toBe(false);
  });
});

describe('canonicalJson / parseNamespaceFile', () => {
  it('sorts keys by code unit, one key per line, two-space indent, final newline', () => {
    expect(canonicalJson({ b: 'b', B: 'B', a: 'a', 'error.x': 'X' })).toBe('{\n  "B": "B",\n  "a": "a",\n  "b": "b",\n  "error.x": "X"\n}\n');
    expect(canonicalJson({})).toBe('{}\n');
  });

  it('rejects conflict markers, arrays and non-string values', () => {
    expect(parseNamespaceFile('<<<<<<< HEAD\n{}')).toHaveProperty('error');
    expect(parseNamespaceFile('[]')).toEqual({ error: 'must be a JSON object' });
    expect(parseNamespaceFile('{"a": 1}')).toHaveProperty('error');
    expect(parseNamespaceFile('{"a": "b"}')).toEqual({ entries: { a: 'b' } });
  });

  it('keeps namespaces and default in step with src/i18n', () => {
    expect(SCRIPT_NAMESPACES).toEqual([...NAMESPACES]);
    expect(SCRIPT_DEFAULT_NAMESPACE).toBe(DEFAULT_NAMESPACE);
  });
});

describe('run', () => {
  const empty = Object.fromEntries(NAMESPACES.map((ns) => [`public/lang/en/${ns}.json`, '{}\n']));

  it('--check fails on a missing key and names the file and the key', async () => {
    const root = await project({ ...empty, 'src/A.tsx': `t('Mute', { ns: 'buttons' });` });
    const result = await run({ root, check: true });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(['public/lang/en/buttons.json: missing key "Mute"']);
    expect(await read(root, 'public/lang/en/buttons.json')).toBe('{}\n'); // --check never writes
  });

  it('--check fails on unsorted or differently formatted files and on duplicates', async () => {
    const unsorted = await project({ ...empty, 'public/lang/en/labels.json': '{\n  "b": "b",\n  "a": "a"\n}\n', 'src/A.ts': `t('a'); t('b');` });
    expect((await run({ root: unsorted, check: true })).problems).toEqual([expect.stringContaining('labels.json: not normalised')]);

    const oneLine = await project({ ...empty, 'public/lang/en/labels.json': '{"a": "a"}\n', 'src/A.ts': `t('a');` });
    expect((await run({ root: oneLine, check: true })).problems).toEqual([expect.stringContaining('not normalised')]);

    const duplicate = await project({ ...empty, 'public/lang/en/labels.json': '{\n  "a": "a",\n  "a": "a"\n}\n', 'src/A.ts': `t('a');` });
    expect((await run({ root: duplicate, check: true })).problems).toEqual([expect.stringContaining('not normalised')]);

    const noNewline = await project({ ...empty, 'public/lang/en/labels.json': '{}', 'src/A.ts': '' });
    expect((await run({ root: noNewline, check: true })).ok).toBe(false);
  });

  it('--check fails on a missing file, invalid JSON and an English value that differs from the key', async () => {
    const missingFile = await project({ 'src/A.ts': '' });
    expect((await run({ root: missingFile, check: true })).problems).toHaveLength(NAMESPACES.length);

    const conflict = await project({ ...empty, 'public/lang/en/labels.json': '<<<<<<< HEAD\n{}\n', 'src/A.ts': '' });
    expect((await run({ root: conflict, check: true })).problems).toEqual([expect.stringContaining('invalid JSON')]);

    const changed = await project({ ...empty, 'public/lang/en/labels.json': '{\n  "Mute": "Silence"\n}\n', 'src/A.ts': `t('Mute');` });
    expect((await run({ root: changed, check: true })).problems).toEqual([expect.stringContaining('must equal the key')]);
  });

  it('--check passes when every key is present and the files are normalised; extra keys (error.<code>) are allowed', async () => {
    const root = await project({
      ...empty,
      'public/lang/en/labels.json': canonicalJson({ Join: 'Join' }),
      'public/lang/en/toasts.json': canonicalJson({ 'error.room.full': 'This room is full.', Saved: 'Saved' }),
      'src/A.tsx': `t('Join'); t('Saved', { ns: 'toasts' });`,
      'src/A.test.tsx': `t('Only in a test');`,
    });
    expect(await run({ root, check: true })).toMatchObject({ ok: true, problems: [] });
  });

  it('without --check adds missing keys (value = key), sorts, keeps existing entries and is idempotent', async () => {
    const root = await project({
      ...empty,
      'public/lang/en/toasts.json': '{\n  "error.room.full": "This room is full.",\n  "Zed": "Zed"\n}\n',
      'src/A.tsx': `t('Beta', { ns: 'toasts' }); t('Alpha', { ns: 'toasts' }); t('Zed', { ns: 'toasts' });`,
    });
    const first = await run({ root });
    expect(first).toMatchObject({ ok: true, written: ['public/lang/en/toasts.json'], added: 2 });
    expect(await read(root, 'public/lang/en/toasts.json')).toBe(
      '{\n  "Alpha": "Alpha",\n  "Beta": "Beta",\n  "Zed": "Zed",\n  "error.room.full": "This room is full."\n}\n',
    );
    expect(await run({ root })).toMatchObject({ ok: true, written: [], added: 0 });
    expect((await run({ root, check: true })).ok).toBe(true);
  });

  it('without --check creates missing files and normalises existing ones without dropping keys', async () => {
    const root = await project({ 'public/lang/en/labels.json': '{"b": "B!", "a": "a"}', 'src/A.ts': '' });
    const result = await run({ root });
    expect(result.ok).toBe(true);
    expect(result.written).toHaveLength(NAMESPACES.length);
    expect(await read(root, 'public/lang/en/labels.json')).toBe('{\n  "a": "a",\n  "b": "B!"\n}\n');
    expect(await read(root, 'public/lang/en/tooltips.json')).toBe('{}\n');
  });

  it('never overwrites an unreadable file', async () => {
    const root = await project({ ...empty, 'public/lang/en/labels.json': '<<<<<<< HEAD\n"keep": "me"\n', 'src/A.ts': `t('New');` });
    const result = await run({ root });
    expect(result.ok).toBe(false);
    expect(await read(root, 'public/lang/en/labels.json')).toBe('<<<<<<< HEAD\n"keep": "me"\n');
  });

  it('reports source problems in both modes', async () => {
    const root = await project({ ...empty, 'src/A.ts': `t('X', { ns: 'wrong' });` });
    expect((await run({ root, check: true })).problems).toEqual([expect.stringContaining('unknown namespace')]);
    expect((await run({ root })).ok).toBe(false);
  });

  it('plural variants stand in for the source key: nothing is required, added, reported or removed', async () => {
    const plural = canonicalJson({ '{{count}} guest_one': '{{count}} guest', '{{count}} guest_other': '{{count}} guests', 'Other_other': 'x' });
    const root = await project({ ...empty, 'public/lang/en/labels.json': plural, 'src/A.tsx': `t('{{count}} guest', { count });` });
    expect(await run({ root, check: true })).toMatchObject({ ok: true, problems: [] });
    expect(await run({ root })).toMatchObject({ ok: true, written: [], added: 0 });
    expect(await read(root, 'public/lang/en/labels.json')).toBe(plural);
  });

  it('a lone plural form counts too, but an unrelated key with the same prefix does not', async () => {
    expect(hasKeyOrPlurals({ 'a_other': 'x' }, 'a')).toBe(true);
    expect(hasKeyOrPlurals({ 'a_ordinal_one': 'x' }, 'a')).toBe(true);
    expect(hasKeyOrPlurals({ 'a_extra': 'x' }, 'a')).toBe(false);
    expect(hasKeyOrPlurals({ 'a b_one': 'x' }, 'a')).toBe(false);
    expect(hasKeyOrPlurals({}, 'a')).toBe(false);
    const root = await project({ ...empty, 'public/lang/en/labels.json': canonicalJson({ 'Mute_extra': 'x' }), 'src/A.ts': `t('Mute');` });
    expect((await run({ root, check: true })).problems).toEqual(['public/lang/en/labels.json: missing key "Mute"']);
  });

  it('keys with quotes, backslashes and unicode survive a round trip', async () => {
    const root = await project({ ...empty, 'src/A.ts': `t("Say \\"hi\\" \\\\ è 日本語");` });
    await run({ root });
    expect(JSON.parse(await read(root, 'public/lang/en/labels.json'))).toEqual({ 'Say "hi" \\ è 日本語': 'Say "hi" \\ è 日本語' });
    expect((await run({ root, check: true })).ok).toBe(true);
  });
});

describe('project files', () => {
  it('public/lang/en is complete and normalised for the current sources (yarn i18n:check)', async () => {
    const result = await run({ root: frontendRoot, check: true });
    expect(result.problems).toEqual([]);
  });

  it('the CLI exits 1 with --check on a broken project and 0 on a good one', async () => {
    const empty = Object.fromEntries(NAMESPACES.map((ns) => [`public/lang/en/${ns}.json`, '{}\n']));
    const broken = await project({ ...empty, 'src/A.ts': `t('Missing');` });
    const bad = spawnSync(process.execPath, [script, '--check', '--root', broken], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('missing key "Missing"');

    const good = await project({ ...empty, 'src/A.ts': '' });
    const ok = spawnSync(process.execPath, [script, '--check', '--root', good], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
  });
});

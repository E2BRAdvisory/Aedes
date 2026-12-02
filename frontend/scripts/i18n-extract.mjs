// @ts-check
/**
 * i18n key extractor and guard (05 P4-T03).
 *
 *   node scripts/i18n-extract.mjs            add the keys found in src/ to public/lang/en/<ns>.json and normalise the files
 *   node scripts/i18n-extract.mjs --check    change nothing; exit 1 when a key is missing or a file is not normalised
 *   node scripts/i18n-extract.mjs --all-languages          also create/complete the files of every other language (missing keys are added as "")
 *   node scripts/i18n-extract.mjs --check --all-languages  also check every language (see "Other languages" below)
 *   options: --root <frontend dir>           (default: the directory above this script; the cwd does not matter)
 *            --max-todo <n>                  with --check --all-languages: fail when more than n entries are still untranslated
 *
 * Other languages (P5-T29): public/lang/<lng>/<ns>.json has the same layout as English. The key is the English source string
 * and the value its translation; an EMPTY value is the explicit "TODO" flag (the runtime falls back to English for it, and the
 * check counts it per language and namespace). Plural strings: English may carry `<key>_one`/`_other`; every other language
 * carries exactly the categories of its own Intl.PluralRules (ar: zero one two few many other; ru: one few many other; ja: other ...)
 * and no plain source key. The check fails on: a missing, unreadable or non-normalised file, a missing or unexpected key, a wrong
 * set of plural categories, a whitespace-only value and a translation whose {{variables}} differ from the English text (the
 * count of a plural may be left out only of a form that stands for ONE integer in that language: "one vote" in German or
 * Arabic, but not the "one" of French, Hindi or Russian, which also covers 0 or 21). Untranslated entries
 * are never an error by themselves: they are counted and printed (and bounded with --max-todo).
 *
 * What is extracted: every call `t('English source', { ns: 'buttons' })` (also `i18n.t(...)`, `this.t(...)`), with
 * the first argument a string literal (or a template literal without substitutions), or a conditional whose branches
 * are such literals: `t(ok ? 'Yes' : 'No')` yields both keys. The namespace comes from a literal
 * `ns` property of the options object and defaults to `labels` (same default as src/i18n/index.ts). Only the name `t`
 * is recognised: renaming it (`const { t: tr } = useI18n()`) or indexing it (`i18n['t']`) is forbidden by the ESLint
 * rule `aedes/i18n-t-name`, otherwise those calls would silently escape extraction. Test files, `.d.ts`
 * files and everything outside src/ are ignored. Dynamic keys (`t(variable)`) cannot be extracted: they are listed as
 * warnings (silent inside src/i18n, which builds keys on purpose), never as failures. `<Trans>` is not used by the app.
 * Parsing uses the TypeScript parser that is already a devDependency (syntax only, no type checking), so JSX text,
 * comments and template literals cannot be mistaken for code.
 *
 * File format of public/lang/en/<ns>.json (a merge-conflict-minimising layout, enforced by --check):
 *   - one flat JSON object, UTF-8, 2-space indent, `"key": "value",` on ONE line per key, final newline;
 *   - keys sorted by UTF-16 code unit order (plain `<`), no duplicates;
 *   - in English the value equals the key for every key found in the sources. Other keys are kept untouched
 *     (the error texts `error.<code>` of the toasts namespace are keyed by code, not by source string);
 *   - plurals: the variants `<key>_zero|_one|_two|_few|_many|_other` (and `_ordinal_*`) may stand in for the source key,
 *     which is then neither required nor added; variants are never reported and never removed.
 * The files are append-only and shared by parallel tasks: the script never removes or rewrites an existing entry.
 * Resolving a merge conflict: keep both sides' lines, then run the script (without --check) to restore order and commas.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import ts from 'typescript';

/** Must match src/i18n/index.ts (a unit test compares both). */
export const NAMESPACES = ['tooltips', 'buttons', 'labels', 'dialogs', 'toasts'];
export const DEFAULT_NAMESPACE = 'labels';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {object} Occurrence
 * @property {string} key
 * @property {string} ns
 * @property {string} file
 * @property {number} line
 */
/**
 * @typedef {object} ScanResult
 * @property {Occurrence[]} found
 * @property {string[]} problems   must be fixed (unknown namespace, non-literal ns, empty key)
 * @property {string[]} warnings   informational (dynamic key, non-literal options)
 */

/** @param {ts.Expression} node @returns {string | null} */
function literalText(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

/**
 * Literal keys of a `t()` first argument, looking through parentheses, `as` casts and conditionals.
 * @param {ts.Expression} node
 * @returns {{ keys: string[], dynamic: boolean }}
 */
function literalKeys(node) {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    return literalKeys(node.expression);
  }
  if (ts.isConditionalExpression(node)) {
    const whenTrue = literalKeys(node.whenTrue);
    const whenFalse = literalKeys(node.whenFalse);
    return { keys: [...whenTrue.keys, ...whenFalse.keys], dynamic: whenTrue.dynamic || whenFalse.dynamic };
  }
  const text = literalText(node);
  return text === null ? { keys: [], dynamic: true } : { keys: [text], dynamic: false };
}

/** @param {ts.PropertyName} name @returns {string | null} */
function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null;
}

/**
 * Find the `t()` calls of one source file.
 * @param {string} text
 * @param {string} file label used in messages (posix relative path)
 * @returns {ScanResult}
 */
export function scanSource(text, file) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const quiet = /(^|\/)src\/i18n\//.test(file);
  /** @type {ScanResult} */
  const result = { found: [], problems: [], warnings: [] };

  /** @param {ts.Node} node */
  const where = (node) => `${file}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`;

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isT = (ts.isIdentifier(callee) && callee.text === 't') || (ts.isPropertyAccessExpression(callee) && callee.name.text === 't');
      // `tNode(t, 'key', options, nodes)` (src/i18n/nodes.tsx): the key and the options are one argument further
      const isTNode = ts.isIdentifier(callee) && callee.text === 'tNode';
      const [keyArg, optionsArg] = isTNode ? node.arguments.slice(1) : node.arguments;
      if ((isT || isTNode) && keyArg !== undefined) {
        const { keys, dynamic } = literalKeys(keyArg);
        if (dynamic && !quiet) result.warnings.push(`${where(node)}: t() with a non-literal key cannot be extracted${keys.length > 0 ? ' (only its literal branches are)' : ''}`);
        let ns = DEFAULT_NAMESPACE;
        let nsKnown = true;
        if (keys.length > 0 && optionsArg !== undefined && ts.isObjectLiteralExpression(optionsArg)) {
          for (const property of optionsArg.properties) {
            if (property.name === undefined || propertyName(property.name) !== 'ns') continue;
            const value = ts.isPropertyAssignment(property) ? literalText(property.initializer) : null;
            if (value === null) {
              nsKnown = false;
              result.problems.push(`${where(property)}: the "ns" option of t(${JSON.stringify(keys[0])}) must be a string literal`);
            } else {
              ns = value;
            }
          }
        } else if (keys.length > 0 && optionsArg !== undefined) {
          result.warnings.push(`${where(node)}: t(${JSON.stringify(keys[0])}) has a non-literal options argument; assuming namespace "${DEFAULT_NAMESPACE}"`);
        }
        for (const key of keys) {
          if (key === '') result.problems.push(`${where(node)}: empty i18n key`);
          else if (!nsKnown) continue; // already reported: do not file the key under a namespace we had to guess
          else if (NAMESPACES.includes(ns)) result.found.push({ key, ns, file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
          else result.problems.push(`${where(node)}: unknown namespace "${ns}" (expected ${NAMESPACES.join(', ')})`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}

/** Source files that take part in extraction. @param {string} rel posix path relative to the frontend root */
export function isExtractable(rel) {
  return /^src\/.*\.tsx?$/.test(rel) && !/\.d\.ts$/.test(rel) && !/\.test\.tsx?$/.test(rel);
}

/**
 * @param {string} root frontend directory
 * @returns {Promise<{ file: string, text: string }[]>}
 */
async function readSources(root) {
  const dir = path.join(root, 'src');
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .filter(isExtractable)
    .sort();
  return Promise.all(files.map(async (file) => ({ file, text: await readFile(path.join(root, file), 'utf8') })));
}

/** UTF-16 code unit order: independent of locale and ICU version. @param {string} a @param {string} b */
function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const PLURAL_VARIANT = /_(?:ordinal_)?(?:zero|one|two|few|many|other)$/;

/**
 * Is `key` provided by the file: itself, or at least one plural variant `<key>_one`, `<key>_other`, ...
 * @param {Record<string, string>} entries @param {string} key
 */
export function hasKeyOrPlurals(entries, key) {
  return Object.hasOwn(entries, key) || Object.keys(entries).some((k) => k.startsWith(`${key}_`) && PLURAL_VARIANT.test(k) && k.slice(0, k.search(PLURAL_VARIANT)) === key);
}

/**
 * The only accepted serialisation of a namespace file.
 * @param {Record<string, string>} entries
 */
export function canonicalJson(entries) {
  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => compareKeys(a, b)));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/**
 * Parse a namespace file.
 * @param {string} text
 * @returns {{ entries: Record<string, string> } | { error: string }}
 */
export function parseNamespaceFile(text) {
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { error: `invalid JSON (${error instanceof Error ? error.message : 'parse error'}); merge conflict markers?` };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return { error: 'must be a JSON object' };
  const pairs = Object.entries(data);
  const bad = pairs.find(([, value]) => typeof value !== 'string');
  if (bad !== undefined) return { error: `the value of ${JSON.stringify(bad[0])} is not a string` };
  return { entries: /** @type {Record<string, string>} */ (Object.fromEntries(pairs)) };
}

/**
 * @typedef {object} RunOptions
 * @property {string} [root]
 * @property {boolean} [check]
 * @property {(line: string) => void} [log]
 */

/**
 * @param {RunOptions} [options]
 * @returns {Promise<{ ok: boolean, problems: string[], warnings: string[], written: string[], added: number }>}
 */
export async function run(options = {}) {
  const root = options.root ?? ROOT;
  const check = options.check ?? false;
  const log = options.log ?? (() => undefined);

  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {Map<string, Set<string>>} */
  const wanted = new Map(NAMESPACES.map((ns) => [ns, new Set()]));
  for (const { file, text } of await readSources(root)) {
    const scan = scanSource(text, file);
    problems.push(...scan.problems);
    warnings.push(...scan.warnings);
    for (const { key, ns } of scan.found) wanted.get(ns)?.add(key);
  }

  /** @type {string[]} */
  const written = [];
  let added = 0;
  for (const ns of NAMESPACES) {
    const rel = `public/lang/en/${ns}.json`;
    const file = path.join(root, rel);
    const keys = [...(wanted.get(ns) ?? [])];
    const onDisk = existsSync(file) ? await readFile(file, 'utf8') : null;

    /** @type {Record<string, string>} */
    let existing = {};
    if (onDisk === null) {
      if (check) problems.push(`${rel}: file is missing`);
    } else {
      const parsed = parseNamespaceFile(onDisk);
      if ('error' in parsed) {
        problems.push(`${rel}: ${parsed.error}`);
        continue; // never overwrite a file we cannot read: it may hold somebody else's keys
      }
      existing = parsed.entries;
    }

    const missing = keys.filter((key) => !hasKeyOrPlurals(existing, key)).sort(compareKeys);
    for (const key of missing) if (check) problems.push(`${rel}: missing key ${JSON.stringify(key)}`);
    for (const key of keys) {
      const value = existing[key];
      if (value !== undefined && value !== key) problems.push(`${rel}: English value of ${JSON.stringify(key)} must equal the key (found ${JSON.stringify(value)})`);
    }

    if (check) {
      if (onDisk !== null && onDisk !== canonicalJson(existing)) {
        problems.push(`${rel}: not normalised (one "key": "value" per line, keys sorted, no duplicates, 2-space indent, final newline); run: node scripts/i18n-extract.mjs`);
      }
      continue;
    }

    const next = canonicalJson({ ...existing, ...Object.fromEntries(missing.map((key) => [key, key])) });
    if (next !== onDisk) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, next);
      written.push(rel);
      added += missing.length;
      log(`${rel}: ${String(missing.length)} key(s) added`);
    }
  }
  return { ok: problems.length === 0, problems, warnings, written, added };
}

// ---- Other languages (P5-T29) ------------------------------------------------------------------------------------

const PLURAL_VARIANT_PARTS = /^(.*)_(ordinal_)?(zero|one|two|few|many|other)$/s;

/**
 * What a non-English file of `lang` must contain, derived from the English entries: every plain key, and for each plural
 * string the variants of the language's own plural categories (never the plain source key, never English's variants).
 * @param {Record<string, string>} enEntries
 * @param {string} lang
 * @returns {Map<string, { source: string, category: string | null, ordinal: boolean }>}  key -> English text to compare variables with
 */
export function expectedEntries(enEntries, lang) {
  /** @type {Map<string, { ordinal: boolean, forms: Map<string, string> }>} */
  const plurals = new Map();
  for (const [key, value] of Object.entries(enEntries)) {
    const match = PLURAL_VARIANT_PARTS.exec(key);
    if (match === null) continue;
    const base = match[1] ?? '';
    const entry = plurals.get(base) ?? { ordinal: match[2] !== undefined, forms: new Map() };
    entry.forms.set(match[3] ?? 'other', value);
    plurals.set(base, entry);
  }
  /** @type {Map<string, { source: string, category: string | null, ordinal: boolean }>} */
  const expected = new Map();
  for (const [key, value] of Object.entries(enEntries)) {
    if (PLURAL_VARIANT_PARTS.test(key) || plurals.has(key)) continue;
    expected.set(key, { source: value, category: null, ordinal: false });
  }
  for (const [base, { ordinal, forms }] of plurals) {
    const source = forms.get('other') ?? enEntries[base] ?? [...forms.values()][0] ?? base;
    const categories = new Intl.PluralRules(lang, { type: ordinal ? 'ordinal' : 'cardinal' }).resolvedOptions().pluralCategories;
    for (const category of categories) expected.set(`${base}_${ordinal ? 'ordinal_' : ''}${category}`, { source, category, ordinal });
  }
  return expected;
}

/**
 * Does the plural category of a language stand for ONE integer only (Arabic zero/one/two, German and English "one" = 1)?
 * Then the text may say the number in words ("one vote", "صوت واحد") and leave {{count}} out. A category that covers
 * several integers (French "one" = 0 and 1, Russian "one" = 1, 21, 31, ..., Hindi "one" = 0 and 1) must show the number.
 * Looked at on 0..1000 and a few larger round numbers: the CLDR rules of today do not distinguish more.
 * @param {string} language @param {string} category @param {boolean} ordinal
 */
export function coversOneInteger(language, category, ordinal = false) {
  const rules = new Intl.PluralRules(language, { type: ordinal ? 'ordinal' : 'cardinal' });
  let hits = 0;
  for (const n of [...Array.from({ length: 1001 }, (_, i) => i), 10_000, 100_000, 1_000_000, 1_000_000_000]) {
    if (rules.select(n) === category) hits += 1;
    if (hits > 1) return false;
  }
  return hits === 1;
}

/** The names of the {{variables}} of a text, formatter and spaces dropped: `{{ n, number }}` -> `n`. @param {string} text */
export function variablesOf(text) {
  return [...new Set([...text.matchAll(/\{\{\s*([^,}\s]+)[^}]*\}\}/g)].map((m) => m[1] ?? ''))].sort();
}

/**
 * @param {string} value translation
 * @param {string} source English text
 * @param {string | null} category plural category of the key, if any
 * @param {string | null} [language] the language of the translation; without it {{count}} is always required
 * @param {boolean} [ordinal] the category is an ordinal one
 * @returns {string | null} the reason it is wrong
 */
export function variableProblem(value, source, category, language = null, ordinal = false) {
  const want = variablesOf(source);
  const got = variablesOf(value);
  const optional = category !== null && language !== null && coversOneInteger(language, category, ordinal) ? 'count' : null;
  const missing = want.filter((name) => !got.includes(name) && name !== optional);
  const extra = got.filter((name) => !want.includes(name));
  if (missing.length === 0 && extra.length === 0) return null;
  return `variables differ from the English text (${[...missing.map((n) => `missing {{${n}}}`), ...extra.map((n) => `unexpected {{${n}}}`)].join(', ')})`;
}

/** The language directories under public/lang, sorted. @param {string} root */
export async function listLanguages(root) {
  const dir = path.join(root, 'public/lang');
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/**
 * @typedef {object} LanguageReport
 * @property {string} language
 * @property {number} total
 * @property {number} todo
 * @property {Record<string, { total: number, todo: number }>} namespaces
 */

/**
 * Check (or, without `check`, create and complete) the files of every language but English.
 * @param {{ root?: string, check?: boolean, log?: (line: string) => void, maxTodo?: number }} [options]
 * @returns {Promise<{ ok: boolean, problems: string[], reports: LanguageReport[], todo: number, written: string[] }>}
 */
export async function runLanguages(options = {}) {
  const root = options.root ?? ROOT;
  const check = options.check ?? false;
  const log = options.log ?? (() => undefined);
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const written = [];
  /** @type {LanguageReport[]} */
  const reports = [];

  /** @type {Record<string, Record<string, string>>} */
  const english = {};
  for (const ns of NAMESPACES) {
    const file = path.join(root, `public/lang/en/${ns}.json`);
    const parsed = existsSync(file) ? parseNamespaceFile(await readFile(file, 'utf8')) : { error: 'file is missing' };
    if ('error' in parsed) {
      problems.push(`public/lang/en/${ns}.json: ${parsed.error}`);
      continue;
    }
    english[ns] = parsed.entries;
  }
  if (problems.length > 0) return { ok: false, problems, reports, todo: 0, written };

  const languages = (await listLanguages(root)).filter((language) => language !== 'en');
  for (const language of languages) {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(language) || !Intl.PluralRules.supportedLocalesOf(language).includes(language)) {
      problems.push(`public/lang/${language}: not a language tag`);
      continue; // nothing else can be said about a directory that is not a language
    }
    /** @type {LanguageReport} */
    const report = { language, total: 0, todo: 0, namespaces: {} };
    for (const ns of NAMESPACES) {
      const rel = `public/lang/${language}/${ns}.json`;
      const file = path.join(root, rel);
      const expected = expectedEntries(english[ns] ?? {}, language);
      const onDisk = existsSync(file) ? await readFile(file, 'utf8') : null;
      /** @type {Record<string, string>} */
      let existing = {};
      if (onDisk === null) {
        if (check) problems.push(`${rel}: file is missing`);
      } else {
        const parsed = parseNamespaceFile(onDisk);
        if ('error' in parsed) {
          problems.push(`${rel}: ${parsed.error}`);
          continue;
        }
        existing = parsed.entries;
      }

      const missing = [...expected.keys()].filter((key) => !Object.hasOwn(existing, key)).sort(compareKeys);
      const unexpected = Object.keys(existing).filter((key) => !expected.has(key)).sort(compareKeys);
      const cap = (/** @type {string[]} */ keys) => keys.slice(0, 5).map((k) => JSON.stringify(k)).join(', ') + (keys.length > 5 ? ` and ${String(keys.length - 5)} more` : '');
      if (check && missing.length > 0) problems.push(`${rel}: ${String(missing.length)} missing key(s): ${cap(missing)}; run: node scripts/i18n-extract.mjs --all-languages`);
      if (unexpected.length > 0) problems.push(`${rel}: ${String(unexpected.length)} unexpected key(s) (not in English, or a plural category the language does not have): ${cap(unexpected)}`);

      let todo = 0;
      for (const [key, { source, category, ordinal }] of expected) {
        const value = existing[key];
        if (value === undefined) {
          if (!check) todo += 1;
          continue;
        }
        if (value === '') {
          todo += 1;
          continue;
        }
        if (value.trim() === '') {
          problems.push(`${rel}: the value of ${JSON.stringify(key)} is blank (use "" for an untranslated entry)`);
          continue;
        }
        const reason = variableProblem(value, source, category, language, ordinal);
        if (reason !== null) problems.push(`${rel}: ${JSON.stringify(key)}: ${reason}`);
      }
      report.total += expected.size;
      report.todo += todo + (check ? missing.length : 0);
      report.namespaces[ns] = { total: expected.size, todo: todo + (check ? missing.length : 0) };

      if (check) {
        if (onDisk !== null && onDisk !== canonicalJson(existing)) problems.push(`${rel}: not normalised (one "key": "value" per line, keys sorted, no duplicates, 2-space indent, final newline); run: node scripts/i18n-extract.mjs --all-languages`);
        continue;
      }
      const next = canonicalJson({ ...existing, ...Object.fromEntries(missing.map((key) => [key, ''])) });
      if (next !== onDisk) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, next);
        written.push(rel);
        log(`${rel}: ${String(missing.length)} key(s) added as TODO`);
      }
    }
    reports.push(report);
  }

  const todo = reports.reduce((sum, report) => sum + report.todo, 0);
  if (options.maxTodo !== undefined && check && todo > options.maxTodo) problems.push(`${String(todo)} untranslated entries exceed --max-todo ${String(options.maxTodo)}`);
  return { ok: problems.length === 0, problems, reports, todo, written };
}

/** One line per language: translated share and TODO count, then the total. @param {LanguageReport[]} reports */
export function formatReports(reports) {
  const lines = reports.map(({ language, total, todo, namespaces }) => {
    const share = total === 0 ? 100 : ((total - todo) / total) * 100;
    const parts = NAMESPACES.map((ns) => `${ns} ${String(namespaces[ns]?.todo ?? 0)}`).join(', ');
    return `  ${language.padEnd(3)} ${share.toFixed(1).padStart(5)}% translated, TODO ${String(todo).padStart(4)} (${parts})`;
  });
  const total = reports.reduce((sum, report) => sum + report.total, 0);
  const todo = reports.reduce((sum, report) => sum + report.todo, 0);
  lines.push(`  total TODO: ${String(todo)} of ${String(total)} entries in ${String(reports.length)} language(s)`);
  return lines;
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      root: { type: 'string' },
      'all-languages': { type: 'boolean', default: false },
      'max-todo': { type: 'string' },
    },
  });
  const log = (/** @type {string} */ line) => {
    console.log(line);
  };
  const root = values.root === undefined ? undefined : path.resolve(values.root);
  const result = await run({ ...(root === undefined ? {} : { root }), check: values.check, log });
  for (const warning of result.warnings) console.warn(`warning: ${warning}`);
  const problems = [...result.problems];
  /** @type {Awaited<ReturnType<typeof runLanguages>> | null} */
  let languages = null;
  if (values['all-languages']) {
    const maxTodo = values['max-todo'] === undefined ? undefined : Number(values['max-todo']);
    if (maxTodo !== undefined && !Number.isInteger(maxTodo)) throw new Error('--max-todo takes an integer');
    languages = await runLanguages({ ...(root === undefined ? {} : { root }), check: values.check, log, ...(maxTodo === undefined ? {} : { maxTodo }) });
    problems.push(...languages.problems);
    for (const line of formatReports(languages.reports)) log(line);
  }
  for (const problem of problems) console.error(`error: ${problem}`);
  if (problems.length > 0) {
    console.error(`i18n: ${String(problems.length)} problem(s)`);
    process.exit(1);
  }
  const scope = languages === null ? '' : ` in ${String(languages.reports.length + 1)} languages`;
  console.log(values.check ? `i18n: keys complete and files normalised${scope}` : `i18n: up to date (${String(result.added)} key(s) added)${scope}`);
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

// @ts-check
/**
 * i18n key extractor and guard (05 P4-T03).
 *
 *   node scripts/i18n-extract.mjs            add the keys found in src/ to public/lang/en/<ns>.json and normalise the files
 *   node scripts/i18n-extract.mjs --check    change nothing; exit 1 when a key is missing or a file is not normalised
 *   options: --root <frontend dir>           (default: the directory above this script; the cwd does not matter)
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
      const [keyArg, optionsArg] = node.arguments;
      if (isT && keyArg !== undefined) {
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

async function main() {
  const { values } = parseArgs({ options: { check: { type: 'boolean', default: false }, root: { type: 'string' } } });
  const result = await run({
    ...(values.root === undefined ? {} : { root: path.resolve(values.root) }),
    check: values.check,
    log: (line) => {
      console.log(line);
    },
  });
  for (const warning of result.warnings) console.warn(`warning: ${warning}`);
  for (const problem of result.problems) console.error(`error: ${problem}`);
  if (!result.ok) {
    console.error(`i18n: ${String(result.problems.length)} problem(s)`);
    process.exit(1);
  }
  console.log(values.check ? 'i18n: keys complete and files normalised' : `i18n: up to date (${String(result.added)} key(s) added)`);
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

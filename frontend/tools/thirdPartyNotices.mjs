// @ts-check
/**
 * Third-party notices of the production bundle (P6-T12 review).
 *
 * esbuild is run with `legalComments: 'none'` (the comments would swell every chunk), so the attribution that the MIT/BSD/Apache licences of the
 * bundled packages ask for is produced here instead: one text file, `THIRD_PARTY_NOTICES.txt`, in the root of the build output, listing every npm
 * package that ended up in the bundle (taken from the esbuild metafiles: only inputs that contribute bytes to an output) with its version, declared
 * licence, home and the full text of its licence files. Nothing in it depends on the time or the machine, so the build stays deterministic.
 *
 * Fonts, the RNNoise runtime and the vbg assets copied from `public/` keep the licence files that sit next to them (see the header of the file).
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

/** Licence files larger than this are not inlined (a licence is a few KB; anything bigger is not one). */
const LICENSE_MAX_BYTES = 128 * 1024;
const LICENSE_FILE = /^(licen[cs]e|licen[cs]es|copying|notice|unlicense)([.\-_].*)?$/i;

/**
 * Packages whose code is in the output of the given esbuild metafiles.
 * @param {ReadonlyArray<import('esbuild').Metafile>} metafiles
 * @returns {string[]} package directories relative to the project root, posix separators, sorted, unique
 */
export function bundledPackageDirs(metafiles) {
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const meta of metafiles) {
    /** @type {Set<string>} */
    const used = new Set();
    for (const output of Object.values(meta.outputs)) {
      for (const [input, info] of Object.entries(output.inputs)) if (info.bytesInOutput > 0) used.add(input);
    }
    for (const input of used) {
      const dir = packageDirOf(input);
      if (dir !== null) dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

/**
 * `../node_modules/@scope/pkg/dist/x.js` -> `../node_modules/@scope/pkg` (the LAST node_modules segment wins: nested installs), or null.
 * @param {string} input
 */
export function packageDirOf(input) {
  const parts = input.split(/[\\/]/);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return null;
  const first = parts[at + 1];
  if (first === undefined || first === '' || first.startsWith('.')) return null;
  if (first.startsWith('@')) {
    const second = parts[at + 2];
    return second === undefined || second === '' ? null : parts.slice(0, at + 3).join('/');
  }
  return parts.slice(0, at + 2).join('/');
}

/**
 * @typedef {object} PackageNotice
 * @property {string} name
 * @property {string} version
 * @property {string} license     declared SPDX expression (or "UNKNOWN")
 * @property {string} homepage    empty when the package does not say
 * @property {string} author      empty when the package does not say
 * @property {{ file: string, text: string }[]} texts
 */

/** @param {unknown} v @returns {string} */
function str(v) {
  return typeof v === 'string' ? v : '';
}

/**
 * Reads the package.json and the licence files of a package directory; null when there is no readable package.json.
 * @param {string} dir absolute
 * @returns {Promise<PackageNotice | null>}
 */
export async function readPackageNotice(dir) {
  let pkg;
  try {
    pkg = /** @type {Record<string, unknown>} */ (JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')));
  } catch {
    return null;
  }
  const name = str(pkg['name']);
  if (name === '') return null;
  const licenseField = pkg['license'];
  const legacy = Array.isArray(pkg['licenses']) ? pkg['licenses'].map((l) => str(/** @type {Record<string, unknown>} */ (l)['type'])).filter(Boolean).join(' OR ') : '';
  const license =
    str(licenseField) !== '' ? str(licenseField) : typeof licenseField === 'object' && licenseField !== null ? str(/** @type {Record<string, unknown>} */ (licenseField)['type']) : legacy;
  const repo = pkg['repository'];
  const homepage = str(pkg['homepage']) || (typeof repo === 'string' ? repo : typeof repo === 'object' && repo !== null ? str(/** @type {Record<string, unknown>} */ (repo)['url']) : '');
  const authorField = pkg['author'];
  const author = typeof authorField === 'string' ? authorField : typeof authorField === 'object' && authorField !== null ? str(/** @type {Record<string, unknown>} */ (authorField)['name']) : '';
  /** @type {{ file: string, text: string }[]} */
  const texts = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !LICENSE_FILE.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if ((await stat(full)).size > LICENSE_MAX_BYTES) continue;
    texts.push({ file: entry.name, text: (await readFile(full, 'utf8')).replace(/\r\n?/g, '\n').trim() });
  }
  return { name, version: str(pkg['version']), license: license === '' ? 'UNKNOWN' : license, homepage, author, texts };
}

const RULE = '='.repeat(78);

/**
 * The text of the notices file. Sorted by name then version; identical for identical input.
 * @param {ReadonlyArray<PackageNotice>} notices
 */
export function renderNotices(notices) {
  const sorted = [...notices].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const out = [
    'Aedes - third-party notices',
    '',
    'The web application bundle contains the following open-source packages. Each is distributed under its own licence, reproduced below.',
    'The fonts (public/fonts/OFL-*.txt), the RNNoise runtime (LICENSE-rnnoise-*.txt, LICENSE-emscripten-runtime.txt) and the MediaPipe assets',
    'are shipped with the licence files that sit next to them.',
    '',
    `Packages: ${sorted.length}`,
    '',
  ];
  for (const n of sorted) {
    out.push(RULE, `${n.name} ${n.version}`.trimEnd(), `Licence: ${n.license}`);
    if (n.author !== '') out.push(`Author: ${n.author}`);
    if (n.homepage !== '') out.push(`Source: ${n.homepage}`);
    out.push('');
    if (n.texts.length === 0) {
      const spdx = /^[A-Za-z0-9.+-]+$/.test(n.license) && n.license !== 'UNKNOWN' ? ` Text of the licence: https://spdx.org/licenses/${n.license}.html` : '';
      out.push(`(the package ships no licence file; the licence above is the one it declares.${spdx})`, '');
    }
    for (const t of n.texts) out.push(n.texts.length > 1 ? `--- ${t.file}` : '', t.text, '');
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/**
 * Writes `THIRD_PARTY_NOTICES.txt` into `outDir`.
 * @param {{ root: string, outDir: string, metafiles: ReadonlyArray<import('esbuild').Metafile>, extraPackages?: readonly string[] }} options
 *   `extraPackages`: names of packages whose files are copied into the output without going through esbuild (the MediaPipe wasm runtime).
 * @returns {Promise<PackageNotice[]>}
 */
export async function writeThirdPartyNotices({ root, outDir, metafiles, extraPackages = [] }) {
  const dirs = new Set(bundledPackageDirs(metafiles));
  for (const name of extraPackages) dirs.add(`node_modules/${name}`);
  /** @type {Map<string, PackageNotice>} */
  const byKey = new Map();
  for (const rel of dirs) {
    const abs = path.resolve(root, rel);
    if (!existsSync(abs)) continue;
    const notice = await readPackageNotice(abs);
    if (notice !== null) byKey.set(`${notice.name}@${notice.version}`, notice);
  }
  const list = [...byKey.values()];
  await writeFile(path.join(outDir, NOTICES_FILE), renderNotices(list));
  return list;
}

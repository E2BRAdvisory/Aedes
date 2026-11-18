// @ts-check
/**
 * Extracts `public/rnnoise.wasm` from the pinned devDependency `@shiguredo/rnnoise-wasm` (Apache-2.0, a build of Xiph's
 * RNNoise, BSD-3-Clause). The package ships the module as a base64 string inside `dist/rnnoise.js`; the bytes are decoded
 * unchanged, so the result is deterministic and its SHA-256 is recorded in `public/rnnoise.wasm.provenance.txt`.
 *
 *   node scripts/extract-rnnoise-wasm.mjs           write public/rnnoise.wasm
 *   node scripts/extract-rnnoise-wasm.mjs --check   change nothing; exit 1 when the file differs from the package
 *   options: --root <frontend dir>                  (default: the directory above this script)
 *
 * Run it again (and update the provenance file) whenever the package version in package.json changes.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = '@shiguredo/rnnoise-wasm';

/** @param {string} source content of dist/rnnoise.js @returns {Buffer} */
export function decodeEmbeddedWasm(source) {
  const found = [...source.matchAll(/"(AGFzbQ[A-Za-z0-9+/=]+)"/g)];
  if (found.length !== 1) throw new Error(`expected exactly one embedded wasm module, found ${String(found.length)}`);
  const bytes = Buffer.from(/** @type {string} */ (found[0]?.[1]), 'base64');
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x0061736d) throw new Error('decoded bytes are not a wasm module');
  return bytes;
}

/** @param {string} root @returns {Promise<Buffer>} */
export async function packageWasm(root) {
  const file = path.join(root, 'node_modules', PACKAGE, 'dist', 'rnnoise.js');
  if (!existsSync(file)) throw new Error(`${PACKAGE} is not installed (run yarn install)`);
  return decodeEmbeddedWasm(await readFile(file, 'utf8'));
}

/** @param {Buffer} bytes */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: 'boolean', default: false }, root: { type: 'string', default: DEFAULT_ROOT } } });
  const root = path.resolve(values.root ?? DEFAULT_ROOT);
  const target = path.join(root, 'public', 'rnnoise.wasm');
  const bytes = await packageWasm(root);
  if (values.check) {
    const current = existsSync(target) ? await readFile(target) : null;
    if (current === null || !current.equals(bytes)) {
      console.error(`rnnoise.wasm differs from ${PACKAGE} (sha256 ${sha256(bytes)}); run: node scripts/extract-rnnoise-wasm.mjs`);
      process.exit(1);
    }
    console.log(`rnnoise.wasm matches ${PACKAGE} (sha256 ${sha256(bytes)})`);
    return;
  }
  await writeFile(target, bytes);
  console.log(`wrote ${target} (${String(bytes.length)} bytes, sha256 ${sha256(bytes)})`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

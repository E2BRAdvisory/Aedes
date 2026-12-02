// @ts-check
/**
 * The real language files of public/lang read from disk, for the unit tests of src/i18n and src/features/settings (P5-T29).
 * Kept in scripts/ because the application project of the TypeScript compiler has no Node types; not part of the bundle.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NAMESPACES } from './i18n-extract.mjs';

export const LANG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/lang');

/** Language directories on disk, sorted. @returns {string[]} */
export function languagesOnDisk() {
  return readdirSync(LANG_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** @type {Map<string, Record<string, string>>} each file is read and parsed once per test worker */
const catalogs = new Map();

/** One namespace file as a plain object (cached: do not modify it). @param {string} language @param {string} namespace @returns {Record<string, string>} */
export function readCatalog(language, namespace) {
  const id = `${language}/${namespace}`;
  let catalog = catalogs.get(id);
  if (catalog === undefined) {
    catalog = /** @type {Record<string, string>} */ (JSON.parse(readFileSync(path.join(LANG_DIR, language, `${namespace}.json`), 'utf8')));
    catalogs.set(id, catalog);
  }
  return catalog;
}

/** Every namespace of a language. @param {string} language @returns {Record<string, Record<string, string>>} */
export function readLanguage(language) {
  return Object.fromEntries(NAMESPACES.map((namespace) => [namespace, readCatalog(language, namespace)]));
}

/**
 * A namespace loader (see `NamespaceLoader` in src/i18n) that serves the real files and records the requests it gets.
 * @returns {{ (language: string, namespace: string): Promise<unknown>, requests: string[] }}
 */
export function diskLoader() {
  /** @type {string[]} */
  const requests = [];
  const loader = (/** @type {string} */ language, /** @type {string} */ namespace) => {
    requests.push(`${language}/${namespace}`);
    return Promise.resolve(readCatalog(language, namespace));
  };
  return Object.assign(loader, { requests });
}

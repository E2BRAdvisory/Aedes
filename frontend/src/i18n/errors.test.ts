import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../core/signaling/protocol.gen';
import { ERROR_KEY_PREFIX, errorToastKey, GENERIC_ERROR_MESSAGE, translateErrorCode } from './errors';
import { createI18n, initI18n, resetI18n, translateError, type I18n } from './index';

/** The registry of 02-SIGNALING-PROTOCOL.md section 2.9, generated from the Go package (wire codes and client-only codes). */
const REGISTRY_CODES: readonly string[] = ERROR_CODES;

const frontendRoot = path.resolve(import.meta.dirname, '../..');

function englishToasts(): Record<string, string> {
  return JSON.parse(readFileSync(path.join(frontendRoot, 'public/lang/en/toasts.json'), 'utf8')) as Record<string, string>;
}

async function makeI18n(bundle: Record<string, string>): Promise<I18n> {
  return createI18n({
    supported: ['en'],
    storage: null,
    search: '',
    languages: [],
    root: null,
    loader: (_language, namespace) => Promise.resolve(namespace === 'toasts' ? bundle : {}),
  });
}

describe('errorToastKey', () => {
  it('prefixes the code', () => {
    expect(ERROR_KEY_PREFIX).toBe('error.');
    expect(errorToastKey('room.full')).toBe('error.room.full');
    expect(errorToastKey('internal')).toBe('error.internal');
  });
});

describe('toasts.json carries the whole error registry', () => {
  it('has a short English text for every code of the registry', () => {
    const toasts = englishToasts();
    for (const code of REGISTRY_CODES) {
      const text = toasts[errorToastKey(code)];
      expect(text, code).toBeTypeOf('string');
      expect(text?.length ?? 0, code).toBeGreaterThan(8);
      expect(text?.length ?? 0, code).toBeLessThan(90);
    }
  });

  it('has no error.* entry outside the registry', () => {
    const known = new Set(REGISTRY_CODES.map(errorToastKey));
    const extra = Object.keys(englishToasts()).filter((key) => key.startsWith(ERROR_KEY_PREFIX) && !known.has(key));
    expect(extra).toEqual([]);
  });

  it('does not describe a server shutdown as a restart (the client reconnects by itself)', () => {
    const text = englishToasts()['error.server.shutting_down'] ?? '';
    expect(text).not.toMatch(/restart/i);
    expect(text).toMatch(/shutting down/i);
  });

  it('contains the generic fallback sentence', () => {
    expect(englishToasts()[GENERIC_ERROR_MESSAGE]).toBe(GENERIC_ERROR_MESSAGE);
  });

  const specDir = process.env['AEDES_SPEC_DIR'];
  const specFile = specDir === undefined ? null : path.join(specDir, '02-SIGNALING-PROTOCOL.md');
  it.skipIf(specFile === null || !existsSync(specFile))('matches the registry table of the signaling spec (AEDES_SPEC_DIR)', () => {
    const markdown = readFileSync(specFile ?? '', 'utf8');
    const start = markdown.indexOf('| Code | Transport |');
    expect(start).toBeGreaterThan(0);
    const table = markdown.slice(start).split('\n\n', 1)[0] ?? '';
    const codes = table
      .split('\n')
      .slice(2)
      .flatMap((row) => (row.split('|')[1] ?? '').match(/`([a-z_.]+)`/g) ?? [])
      .map((token) => token.slice(1, -1));
    expect([...REGISTRY_CODES].sort()).toEqual([...codes].sort());
  });
});

describe('translateErrorCode', () => {
  it('returns the translation for a known code', async () => {
    const i18n = await makeI18n({ 'error.room.full': 'Room is full.' });
    expect(translateErrorCode(i18n, 'room.full')).toBe('Room is full.');
    expect(translateErrorCode(i18n, 'room.full', 'ignored server text')).toBe('Room is full.');
  });

  it('falls back to the caller text for an unknown code, verbatim', async () => {
    const i18n = await makeI18n({});
    expect(translateErrorCode(i18n, 'future.code', 'The server says {{x}}')).toBe('The server says {{x}}');
  });

  it('falls back to the generic English sentence without caller text, and never throws', async () => {
    const i18n = await makeI18n({});
    expect(translateErrorCode(i18n, 'future.code')).toBe(GENERIC_ERROR_MESSAGE);
    expect(translateErrorCode(i18n, 'future.code', '')).toBe(GENERIC_ERROR_MESSAGE);
    expect(translateErrorCode(i18n, '')).toBe(GENERIC_ERROR_MESSAGE);
    expect(translateErrorCode(i18n, '__proto__')).toBe(GENERIC_ERROR_MESSAGE);
  });

  it('falls back when the toasts namespace failed to load', async () => {
    const i18n = await createI18n({
      supported: ['en'],
      storage: null,
      search: '',
      languages: [],
      root: null,
      loader: () => Promise.reject(new Error('offline')),
      onLoadError: () => undefined,
    });
    expect(translateErrorCode(i18n, 'room.full', 'Room is full (server text)')).toBe('Room is full (server text)');
    expect(translateErrorCode(i18n, 'room.full')).toBe(GENERIC_ERROR_MESSAGE);
  });
});

describe('translateError (application instance)', () => {
  it('works before and after initI18n', async () => {
    expect(translateError('room.full', 'Server text')).toBe('Server text');
    expect(translateError('room.full')).toBe(GENERIC_ERROR_MESSAGE);

    const toasts = englishToasts();
    await initI18n({ supported: ['en'], storage: null, search: '', languages: [], root: null, loader: (_l, ns) => Promise.resolve(ns === 'toasts' ? toasts : {}) });
    expect(translateError('room.full')).toBe(toasts['error.room.full']);
    expect(translateError('nope.nope', 'Server text')).toBe('Server text');
    resetI18n();
  });
});

describe('translateErrorCode: English fallback for a language without the key', () => {
  it('shows the specific English text, not the generic sentence, when the active language lacks the code', async () => {
    const bundles: Record<string, Record<string, string>> = {
      it: { 'error.room.full': 'La stanza è piena.' },
      en: { 'error.room.full': 'This room is full.', 'error.room.locked': 'A password is required.' },
    };
    const i18n = await createI18n({
      supported: ['en', 'it'],
      storage: null,
      search: '?lang=it',
      languages: [],
      root: null,
      loader: (language, namespace) => Promise.resolve(namespace === 'toasts' ? (bundles[language] ?? {}) : {}),
    });
    expect(translateErrorCode(i18n, 'room.full')).toBe('La stanza è piena.');
    expect(translateErrorCode(i18n, 'room.locked')).toBe('A password is required.'); // missing in it: English text
    expect(translateErrorCode(i18n, 'room.unknown', 'Server text')).toBe('Server text'); // in neither: caller text
    expect(translateErrorCode(i18n, 'room.unknown')).toBe(GENERIC_ERROR_MESSAGE);
  });
});

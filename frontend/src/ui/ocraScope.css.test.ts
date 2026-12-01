// R15: Ocra (--accent-warn) means "connection through the TURN relay" and nothing else. A warning, a lock or a "reconnecting" note is
// neutral (or Terracotta for a real error). The only other uses are colours the USER picks for content, not a state of the app.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

/** Every rule (selector + body) of a stylesheet, flattened out of at-rules. */
function rules(source: string): { selector: string; body: string }[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}

function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return stylesheets(path);
    return e.name.endsWith('.css') ? [path] : [];
  });
}

/** file (relative to src) -> selectors that may use Ocra, with the reason. */
const ALLOWED: Record<string, { selector: string; why: string }[]> = {
  'features/limen/Limen.css': [{ selector: ".ae-ice[data-kind='relayed'] .ae-ice__chip", why: 'relay indicator of the header' }],
  'features/spatium/Spatium.css': [{ selector: '.sp-conn--relayed', why: 'relay indicator of the tile' }],
  'features/network/NetworkPanel.css': [{ selector: '.netp__badge--relayed', why: 'relay badge of the network panel' }],
  'features/settings/Connectivity.css': [{ selector: '.conn__relay', why: 'relay result of the connectivity test' }],
  'features/tabularium/tabularium.css': [{ selector: ".ae-participant__path[data-path='relayed']", why: 'relay path of a participant' }],
  'features/settings/VideoEffects.css': [{ selector: ".fx__swatch[data-preset='ochre']", why: 'preview of a background the user picks' }],
  'features/editor/editor.css': [{ selector: "[data-ae-color='warn']", why: 'a text colour the user picks for the document' }],
};

describe('R15: --accent-warn (Ocra) is for the TURN relay only', () => {
  it('no stylesheet uses it outside the relay indicators (and the two colours a user picks)', () => {
    const found: Record<string, string[]> = {};
    for (const file of stylesheets(SRC)) {
      const rel = relative(SRC, file);
      if (rel === 'ui/ocraScope.css.test.ts') continue;
      const users = rules(readFileSync(file, 'utf8'))
        .filter((r) => r.body.includes('--accent-warn'))
        .map((r) => r.selector);
      if (users.length > 0) found[rel] = users;
    }
    const expected = Object.fromEntries(Object.entries(ALLOWED).map(([file, list]) => [file, list.map((a) => a.selector)]));
    expect(found).toEqual(expected);
  });

  it('the neutral notices that used to be Ocra stay neutral', () => {
    const body = (file: string, selector: string): string => rules(readFileSync(join(SRC, file), 'utf8')).find((r) => r.selector === selector)?.body ?? '';
    expect(body('features/tabularium/tabularium.css', '.ae-participant__note')).toContain('var(--text-secondary)');
    expect(body('features/tabularium/files/files.css', '.ae-file__warn')).toContain('var(--text-secondary)');
    expect(body('features/whiteboard/whiteboard.css', '.ae-wb__notice--lock')).toContain('var(--border-strong)');
    expect(body('features/editor/editor.css', '.ae-editor__notice--lock')).toContain('var(--border-strong)');
  });
});

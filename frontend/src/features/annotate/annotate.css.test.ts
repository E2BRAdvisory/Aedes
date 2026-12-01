/** P5-T08 (review 1, finding 7): the overlay never covers the controls of the tile. Read from the real style sheets. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = (rel: string): string => readFileSync(join(import.meta.dirname, rel), 'utf8');
const zOf = (sheet: string, selector: string): number => {
  const rule = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(sheet);
  const z = /z-index:\s*(-?\d+)/.exec(rule?.[1] ?? '');
  if (z === null) throw new Error(`no z-index on ${selector}`);
  return Number(z[1]);
};

describe('stacking of the overlay against the tile', () => {
  const annotate = css('./annotate.css');
  const spatium = css('../spatium/Spatium.css');

  it('the overlay is below the bars of the tile (name, menu button), so its drawing surface never covers them', () => {
    const overlay = zOf(annotate, '.ae-annotate');
    expect(overlay).toBe(0);
    expect(zOf(spatium, '.sp-tile__top')).toBeGreaterThan(overlay);
    expect(zOf(spatium, '.sp-tile__bottom')).toBeGreaterThan(overlay);
  });

  it('the overlay itself lets every pointer through; only the surface and the toolbar take it', () => {
    expect(/\.ae-annotate\s*\{[^}]*pointer-events:\s*none/.test(annotate)).toBe(true);
    expect(/\.ae-annotate__surface\s*\{[^}]*pointer-events:\s*auto/.test(annotate)).toBe(true);
    expect(/\.ae-annotate__toolbar\s*\{[^}]*pointer-events:\s*auto/.test(annotate)).toBe(true);
  });

  it('the surface is placed on the content rectangle (custom properties set by the overlay), not on the whole tile', () => {
    expect(/\.ae-annotate__surface\s*\{[^}]*inset-inline-start:\s*var\(--ae-ann-x/.test(annotate)).toBe(true);
    expect(/\.ae-annotate__surface\s*\{[^}]*block-size:\s*var\(--ae-ann-h/.test(annotate)).toBe(true);
  });
});

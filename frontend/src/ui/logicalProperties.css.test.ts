// P5-T29: right-to-left layout is the document direction plus CSS logical properties, never per-component mirroring.
// Arabic, Persian and Urdu flip `<html dir>`; this guard keeps physical (left/right) box properties out of the stylesheets.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '..');

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? cssFiles(full) : entry.name.endsWith('.css') ? [full] : [];
  });
}

/** Physical properties a right-to-left layout would get wrong. `translateX` and `scaleX` are looked at separately. */
const PHYSICAL = /(?:^|[\s{;])(?:margin-(?:left|right)|padding-(?:left|right)|border-(?:left|right)(?:-[a-z]+)?|border-(?:top|bottom)-(?:left|right)-radius|left|right|float|clear)\s*:|text-align\s*:\s*(?:left|right)\b/;

/**
 * Where a physical property is right, with the reason. Everything else must be logical: inline-start/-end, margin-inline,
 * padding-inline, inset-inline, border-inline, border-start-start-radius, text-align: start/end.
 */
const ALLOWED: ReadonlyArray<{ file: string; line: RegExp; why: string }> = [
  { file: 'features/spatium/Spatium.css', line: /^\s*left:\s*0;$/, why: 'the picture-in-picture is positioned from the left/top edge by layouts.ts, in both directions' },
  { file: 'features/editor/editor.css', line: /text-align:\s*right;/, why: 'the author-chosen alignment "right" of a document paragraph' },
];

describe('stylesheets use logical properties', () => {
  const files = cssFiles(SRC).filter((file) => !file.endsWith('.test.css'));

  it('finds the stylesheets of the room zones: Limen, Spatium, Instrumenta, Tabularium', () => {
    const rel = files.map((file) => path.relative(SRC, file));
    for (const wanted of ['features/limen/Limen.css', 'features/spatium/Spatium.css', 'features/instrumenta/Instrumenta.css', 'features/tabularium/tabularium.css', 'ui/Drawer.css']) expect(rel).toContain(wanted);
  });

  it('has no physical left/right margin, padding, border, inset, float or text-align outside the documented exceptions', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(SRC, file);
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          const code = line.replace(/\/\*.*?\*\//g, '');
          if (!PHYSICAL.test(code)) return;
          if (ALLOWED.some((allowed) => allowed.file === rel && allowed.line.test(code))) return;
          offenders.push(`${rel}:${String(index + 1)}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it('flips a horizontal slide or a mirror only through :dir(rtl) or [dir]', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(SRC, file);
      const text = readFileSync(file, 'utf8');
      // a drawer slides in from its own side: the start offset is a variable that :dir(rtl) rules reverse
      if (/translateX\(/.test(text) && rel !== 'ui/Drawer.css') offenders.push(`${rel}: translateX without a :dir(rtl) counterpart`);
    }
    expect(offenders).toEqual([]);
    const drawer = readFileSync(path.join(SRC, 'ui/Drawer.css'), 'utf8');
    expect(drawer).toMatch(/:dir\(rtl\)/);
    expect(readFileSync(path.join(SRC, 'ui/icons/icons.css'), 'utf8')).toMatch(/\.ae-icon--rtl-mirror:dir\(rtl\)/);
  });

  it('keeps the allow list honest: every exception still exists', () => {
    for (const allowed of ALLOWED) {
      const text = readFileSync(path.join(SRC, allowed.file), 'utf8');
      expect(text.split('\n').some((line) => allowed.line.test(line)), allowed.why).toBe(true);
    }
  });
});

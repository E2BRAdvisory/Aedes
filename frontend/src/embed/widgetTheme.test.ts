// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { WIDGET_THEME_VARS } from './widget';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const css = readFileSync(path.join(FRONTEND, 'public/tokens.css'), 'utf8');

function declarations(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<![\w-])(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(match[1] ?? '', (match[2] ?? '').trim());
  return out;
}
function blockOf(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector ${selector} not found`);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
}

const dark = declarations(blockOf(':root'));
const light = new Map([...dark, ...declarations(blockOf('[data-theme="light"]'))]);

/** widget variable -> token of tokens.css. The widget has no tokens.css (it lives on a page of somebody else): its copy must not drift. */
const TOKEN_OF = {
  surface: '--bg-surface',
  hover: '--bg-surface-hover',
  canvas: '--bg-canvas',
  border: '--border-subtle',
  borderStrong: '--border-strong',
  text: '--text-primary',
  textSecondary: '--text-secondary',
  muted: '--text-muted',
  accent: '--accent-primary',
  accentBg: '--accent-primary-bg',
  danger: '--accent-danger',
} as const;

describe('widget colours follow tokens.css', () => {
  for (const [theme, tokens] of [['dark', dark], ['light', light]] as const) {
    it(theme, () => {
      for (const [key, token] of Object.entries(TOKEN_OF)) {
        const want = tokens.get(token);
        expect(want, token).toBeDefined();
        const got = (WIDGET_THEME_VARS[theme] as Record<string, string>)[key];
        expect(got?.replace(/\s+/g, '').toLowerCase(), `${theme} ${key}`).toBe(want?.replace(/\s+/g, '').toLowerCase());
      }
    });
  }
});

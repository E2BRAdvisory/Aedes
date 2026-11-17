// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(path.join(FRONTEND, relative), 'utf8');

// ---------------------------------------------------------------------------------------------------------------
// tokens.css parsing
// ---------------------------------------------------------------------------------------------------------------
function declarations(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<![\w-])(--[\w-]+)\s*:\s*([^;]+);/g)) {
    out.set(match[1] ?? '', (match[2] ?? '').trim());
  }
  return out;
}

function blockOf(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector ${selector} not found in tokens.css`);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
}

const tokensCss = read('public/tokens.css');
const dark = declarations(blockOf(tokensCss, ':root'));
const lightOverrides = declarations(blockOf(tokensCss, '[data-theme="light"]'));
const light = new Map([...dark, ...lightOverrides]);

// ---------------------------------------------------------------------------------------------------------------
// WCAG contrast
// ---------------------------------------------------------------------------------------------------------------
function hex(value: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value);
  if (match === null) throw new Error(`not a #rrggbb colour: ${value}`);
  const n = parseInt(match[1] ?? '', 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(color: string): number {
  const [r, g, b] = hex(color).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

type Theme = 'dark' | 'light';
const palette = (theme: Theme) => (theme === 'dark' ? dark : light);
const value = (theme: Theme, token: string): string => {
  const found = palette(theme).get(`--${token}`);
  if (found === undefined) throw new Error(`token --${token} missing`);
  return found;
};

/** [foreground token, background token] pairs the primitives really render. */
const TEXT_AA = 4.5;
const NON_TEXT_AA = 3;

const SURFACES = ['bg-canvas', 'bg-surface', 'bg-surface-hover'] as const;

describe('contrast of the token pairs (WCAG 2.2 AA)', () => {
  describe.each<Theme>(['dark', 'light'])('%s theme', (theme) => {
    it.each(SURFACES.flatMap((surface) => ['text-primary', 'text-secondary'].map((text) => [text, surface] as const)))('%s on %s reaches 4.5:1', (text, surface) => {
      expect(contrast(value(theme, text), value(theme, surface))).toBeGreaterThanOrEqual(TEXT_AA);
    });

    it.each(['bg-canvas', 'bg-surface'] as const)('the focus ring (--border-active) on %s reaches 3:1', (surface) => {
      expect(contrast(value(theme, 'border-active'), value(theme, surface))).toBeGreaterThanOrEqual(NON_TEXT_AA);
    });
  });

  it('dark: Verde Ossidiana and Ocra text reach 4.5:1 on canvas and surface; Terracotta on canvas', () => {
    for (const surface of ['bg-canvas', 'bg-surface'] as const) {
      expect(contrast(value('dark', 'accent-primary'), value('dark', surface)), `accent-primary on ${surface}`).toBeGreaterThanOrEqual(TEXT_AA);
      expect(contrast(value('dark', 'accent-warn'), value('dark', surface)), `accent-warn on ${surface}`).toBeGreaterThanOrEqual(TEXT_AA);
    }
    expect(contrast(value('dark', 'accent-danger'), value('dark', 'bg-canvas'))).toBeGreaterThanOrEqual(TEXT_AA);
  });

  it('button fills: dark text on Verde Ossidiana (dark) and on Terracotta (both themes) reaches 4.5:1', () => {
    expect(contrast(value('dark', 'bg-canvas'), value('dark', 'accent-primary'))).toBeGreaterThanOrEqual(TEXT_AA);
    expect(contrast(value('dark', 'bg-canvas'), value('dark', 'accent-danger'))).toBeGreaterThanOrEqual(TEXT_AA);
    // the light theme uses --text-primary (#121417, the same dark ink) on the Terracotta fill: see Button.css
    expect(contrast(value('light', 'text-primary'), value('light', 'accent-danger'))).toBeGreaterThanOrEqual(TEXT_AA);
  });

  /**
   * Token pairs of Context/Brand.md that do NOT reach AA and that NO primitive renders as text (the primitives are
   * checked from their own stylesheets in contrast.test.ts, and every pair they render passes). The list is a reminder for
   * whoever owns the brand: the tokens are not touched here. Each entry pins the measured ratio, so when a token is
   * fixed this test fails and the entry is deleted.
   */
  describe('known gaps of the tokens (no primitive uses these pairs as text)', () => {
    const GAPS: readonly { theme: Theme; fg: string; bg: string; required: number; use: string }[] = [
      { theme: 'dark', fg: 'text-muted', bg: 'bg-canvas', required: TEXT_AA, use: 'muted text (3.4:1)' },
      { theme: 'dark', fg: 'text-muted', bg: 'bg-surface', required: TEXT_AA, use: 'muted text (3.0:1)' },
      { theme: 'dark', fg: 'accent-danger', bg: 'bg-surface', required: TEXT_AA, use: 'Terracotta text on a card (4.49:1, 0.01 short)' },
      { theme: 'dark', fg: 'accent-danger', bg: 'bg-surface-hover', required: TEXT_AA, use: 'Terracotta text on hover (4.0:1)' },
      { theme: 'light', fg: 'text-muted', bg: 'bg-canvas', required: TEXT_AA, use: 'muted text (3.8:1)' },
      { theme: 'light', fg: 'text-muted', bg: 'bg-surface', required: TEXT_AA, use: 'muted text (3.4:1)' },
      { theme: 'light', fg: 'accent-primary', bg: 'bg-canvas', required: TEXT_AA, use: 'green text on the light canvas (4.29:1)' },
      { theme: 'light', fg: 'accent-primary', bg: 'bg-surface', required: TEXT_AA, use: 'green text on the light surface (3.85:1)' },
      { theme: 'light', fg: 'bg-canvas', bg: 'accent-primary', required: TEXT_AA, use: 'light label on the green fill (4.29:1)' },
      { theme: 'light', fg: 'accent-danger', bg: 'bg-canvas', required: TEXT_AA, use: '--accent-danger is not redefined for the light theme (3.18:1)' },
      { theme: 'light', fg: 'accent-danger', bg: 'bg-surface', required: NON_TEXT_AA, use: '--accent-danger is not redefined for the light theme (2.85:1, not even 3:1 as a glyph)' },
      { theme: 'light', fg: 'accent-warn', bg: 'bg-canvas', required: NON_TEXT_AA, use: '--accent-warn is not redefined for the light theme (2.09:1)' },
      { theme: 'light', fg: 'accent-warn', bg: 'bg-surface', required: NON_TEXT_AA, use: '--accent-warn is not redefined for the light theme (1.87:1)' },
    ];

    it.each(GAPS)('$theme: $fg on $bg is below $required:1 ($use)', ({ theme, fg, bg, required }) => {
      expect(contrast(value(theme, fg), value(theme, bg))).toBeLessThan(required);
    });

    it('no primitive sets its text colour to a token listed above (those pairs are not rendered as text)', () => {
      const listed = new Set(['text-muted', 'accent-danger', 'accent-primary', 'accent-warn']);
      for (const file of cssFiles('src/ui')) {
        const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
        for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          const colour = /(?<![\w-])color\s*:\s*var\(--([\w-]+)\)/.exec(rule[2] ?? '')?.[1];
          if (colour === undefined || !listed.has(colour)) continue;
          // allowed only for glyph-only rules (3:1 is the requirement and contrast.test.ts measures it)
          const selector = (rule[1] ?? '').trim();
          expect(selector, `${file}: ${selector} sets text colour var(--${colour})`).toMatch(/icon|check|chevron|tone-|--success|--error|--info/);
        }
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// tokens.css content and usage
// ---------------------------------------------------------------------------------------------------------------
describe('tokens.css', () => {
  const BRAND_TOKENS = [
    'bg-canvas', 'bg-surface', 'bg-surface-hover', 'bg-overlay', 'border-subtle', 'border-strong', 'border-active',
    'text-primary', 'text-secondary', 'text-muted', 'accent-primary', 'accent-primary-bg', 'accent-danger', 'accent-danger-bg',
    'accent-warn', 'font-display', 'font-sans', 'font-mono', 'radius-sm', 'radius-md', 'radius-lg', 'radius-pill', 'dock-height', 'header-height',
  ];

  it('defines every token of Brand.md section 3.A, dark by default', () => {
    expect([...dark.keys()].sort()).toEqual(BRAND_TOKENS.map((name) => `--${name}`).sort());
    expect(dark.get('--bg-canvas')).toBe('#121417');
    expect(dark.get('--accent-primary')).toBe('#389882');
    expect(dark.get('--accent-danger')).toBe('#C86D51');
    expect(dark.get('--accent-warn')).toBe('#D99B52');
    expect(dark.get('--header-height')).toBe('56px');
  });

  it('overrides exactly the light-theme tokens of Brand.md', () => {
    expect([...lightOverrides.keys()].sort()).toEqual(
      ['bg-canvas', 'bg-surface', 'bg-surface-hover', 'bg-overlay', 'border-subtle', 'border-strong', 'border-active', 'text-primary', 'text-secondary', 'text-muted', 'accent-primary', 'accent-primary-bg']
        .map((name) => `--${name}`)
        .sort(),
    );
    expect(lightOverrides.get('--bg-canvas')).toBe('#F2EFE9');
    expect(lightOverrides.get('--border-active')).toBe('#2E7D6B');
  });

  it('keeps the colour semantics: Verde Ossidiana is the active border, Ocra differs from Terracotta', () => {
    expect(dark.get('--border-active')).toBe(dark.get('--accent-primary'));
    expect(dark.get('--accent-warn')).not.toBe(dark.get('--accent-danger'));
  });

  it('uses the font families that fonts.css declares', () => {
    expect(dark.get('--font-sans')).toMatch(/^'Inter'/);
    expect(dark.get('--font-mono')).toMatch(/^'JetBrains Mono'/);
    expect(dark.get('--font-display')).toMatch(/^'Cormorant Garamond'/);
  });
});

function cssFiles(dir: string): string[] {
  return readdirSync(path.join(FRONTEND, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
    .map((entry) => path.relative(FRONTEND, path.join(entry.parentPath, entry.name)));
}

describe('stylesheets of the primitives', () => {
  const files = cssFiles('src/ui');

  it('exist for every styled primitive', () => {
    expect(files.map((f) => path.basename(f)).sort()).toEqual(
      ['Button.css', 'Dialog.css', 'Drawer.css', 'Menu.css', 'Select.css', 'Slider.css', 'Spinner.css', 'Switch.css', 'Tabs.css', 'Toast.css', 'Tooltip.css', 'base.css', 'icons.css'].sort(),
    );
  });

  it('read only tokens.css variables or the --ae-* layout constants of base.css', () => {
    const base = declarations(read('src/ui/base.css'));
    for (const file of files) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const match of css.matchAll(/var\(\s*(--[\w-]+)/g)) {
        const name = match[1] ?? '';
        const known = dark.has(name) || name.startsWith('--ae-');
        expect(known, `${file}: var(${name}) is neither a token of tokens.css nor an --ae-* constant`).toBe(true);
      }
      for (const name of [...declarations(css).keys()]) {
        expect(name.startsWith('--ae-'), `${file}: custom property ${name} must be prefixed --ae-`).toBe(true);
      }
    }
    // the shared constants referenced by the primitives are defined in base.css (or locally with a fallback)
    for (const file of files) {
      const css = read(file);
      for (const match of css.matchAll(/var\(\s*(--ae-[\w-]+)\s*([,)])/g)) {
        const name = match[1] ?? '';
        const definedHere = declarations(css).has(name);
        const hasFallback = match[2] === ',';
        expect(base.has(name) || definedHere || hasFallback, `${file}: ${name} is not defined anywhere`).toBe(true);
      }
    }
  });

  it('use logical properties only (RTL mirrors without extra rules)', () => {
    const physical = /(?:^|[\s;{])(?:margin|padding|border)-(?:left|right)\b|(?:^|[\s;{])(?:left|right)\s*:|text-align\s*:\s*(?:left|right)|float\s*:|border-(?:top|bottom)-(?:left|right)-radius/m;
    for (const file of files) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css, `${file} uses a physical property`).not.toMatch(physical);
    }
  });

  it('draw surfaces with hairlines, not shadows (the only box-shadow is the hover tint)', () => {
    for (const file of files) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const match of css.matchAll(/box-shadow\s*:\s*([^;]+);/g)) {
        expect(match[1], file).toMatch(/^(?:none|inset 0 0 0 100vmax var\(--border-subtle\))$/);
      }
    }
  });

  it('never use Ocra (--accent-warn): it is reserved for the TURN relay indicator, which lives outside src/ui', () => {
    for (const file of files) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css, file).not.toContain('--accent-warn');
    }
  });

  it('switch every transition and animation off under prefers-reduced-motion', () => {
    const base = read('src/ui/base.css');
    const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(base)?.[1] ?? '';
    expect(block).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
    expect(block).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(block).toMatch(/scroll-behavior:\s*auto\s*!important/);
    expect(block).toMatch(/\*,/);
    // the spinner also drops the rotation (a still ring is the reduced-motion form)
    expect(read('src/ui/Spinner.css')).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.ae-spinner\s*\{\s*animation: none;/);
    // every animated primitive imports base.css, so that the rule above is always in the bundle
    for (const file of files.filter((f) => /transition|animation/.test(read(f)) && !f.endsWith('base.css'))) {
      expect(read(file), file).toContain("@import './base.css'");
    }
  });
});

describe('fonts', () => {
  const fontsCss = read('public/fonts/fonts.css');
  const faces = [...fontsCss.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');

  it('declares the three families with font-display: swap, woff2 files that exist, and unicode-range subsets', () => {
    expect(faces.length).toBe(8);
    const families = new Set(faces.map((face) => /font-family:\s*'([^']+)'/.exec(face)?.[1]));
    expect([...families].sort()).toEqual(['Cormorant Garamond', 'Inter', 'JetBrains Mono']);
    for (const face of faces) {
      expect(face).toMatch(/font-display:\s*swap/);
      expect(face).toMatch(/unicode-range:/);
      const url = /url\('([^']+)'\)\s*format\('woff2'\)/.exec(face)?.[1];
      expect(url, face).toBeDefined();
      expect(url).toMatch(/^\/fonts\/[\w-]+\.woff2$/);
      expect(existsSync(path.join(FRONTEND, 'public', url ?? '')), `${url} exists`).toBe(true);
    }
  });

  it('ships a real woff2 (wOF2 magic) and the OFL text of each family', () => {
    for (const file of readdirSync(path.join(FRONTEND, 'public/fonts')).filter((f) => f.endsWith('.woff2'))) {
      expect(readFileSync(path.join(FRONTEND, 'public/fonts', file)).subarray(0, 4).toString('ascii'), file).toBe('wOF2');
    }
    for (const licence of ['OFL-Inter.txt', 'OFL-JetBrains-Mono.txt', 'OFL-Cormorant-Garamond.txt']) {
      expect(read(`public/fonts/${licence}`), licence).toContain('SIL Open Font License');
    }
  });

  it('does not fetch anything from a third party (CSP self)', () => {
    expect(fontsCss).not.toMatch(/https?:\/\//);
    expect(tokensCss).not.toMatch(/https?:\/\//);
  });

  it('is linked from index.html together with the favicon; tokens.css is linked by the build', () => {
    const html = read('index.html');
    expect(html).toContain('<link rel="stylesheet" href="/fonts/fonts.css" />');
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
    expect(read('build.mjs')).toContain('/tokens.css');
  });
});

describe('favicon.svg', () => {
  it('is the micro-favicon of Brand.md: 32x32 seal, slate ground, travertine strokes, one green stroke', () => {
    const svg = read('public/favicon.svg');
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('<rect width="32" height="32" rx="7" fill="#121417"/>');
    expect(svg.match(/#389882/g)?.length).toBe(2); // the green bar and its terminal
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
  });
});

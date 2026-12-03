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

/** CIE L*a*b* (D65) of a #rrggbb colour, to compare two hues by perceived distance. */
function lab(color: string): [number, number, number] {
  const [r, g, b] = hex(color).map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047);
  const y = f(r * 0.2126 + g * 0.7152 + b * 0.0722);
  const z = f((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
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

  /**
   * Every text token on every surface and the label of every filled button: AA in both themes (the old palette left text-muted
   * and the light Terracotta/Ocra below it; the Deep Forest Teal palette closes those gaps, so they are asserted, not listed).
   */
  describe.each<Theme>(['dark', 'light'])('%s theme: the complete set of text pairs', (theme) => {
    const TEXT_TOKENS = ['text-primary', 'text-secondary', 'text-muted', 'accent-primary', 'accent-danger', 'accent-warn'] as const;
    it.each(SURFACES.flatMap((surface) => TEXT_TOKENS.map((text) => [text, surface] as const)))('%s on %s reaches 4.5:1', (text, surface) => {
      expect(contrast(value(theme, text), value(theme, surface))).toBeGreaterThanOrEqual(TEXT_AA);
    });

    it.each(['accent-primary', 'accent-danger'] as const)('the canvas colour is a readable label on the %s fill', (fill) => {
      expect(contrast(value(theme, 'bg-canvas'), value(theme, fill))).toBeGreaterThanOrEqual(TEXT_AA);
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
    'accent-warn', 'brand-teal', 'brand-vermilion', 'brand-charcoal', 'brand-sage', 'brand-white', 'font-display', 'font-sans', 'font-mono', 'radius-sm', 'radius-md', 'radius-lg', 'radius-pill', 'dock-height', 'header-height',
  ];

  it('defines every token of Brand.md section 3.A, dark by default', () => {
    expect([...dark.keys()].sort()).toEqual(BRAND_TOKENS.map((name) => `--${name}`).sort());
    expect(dark.get('--bg-canvas')).toBe('#0E1615');
    expect(dark.get('--accent-primary')).toBe('#3DB8A5');
    expect(dark.get('--accent-danger')).toBe('#E8707A');
    expect(dark.get('--accent-warn')).toBe('#D99B52');
    expect(dark.get('--header-height')).toBe('56px');
  });

  it('overrides exactly the light-theme tokens of Brand.md', () => {
    expect([...lightOverrides.keys()].sort()).toEqual(
      ['bg-canvas', 'bg-surface', 'bg-surface-hover', 'bg-overlay', 'border-subtle', 'border-strong', 'border-active', 'text-primary', 'text-secondary', 'text-muted', 'accent-primary', 'accent-primary-bg', 'accent-danger', 'accent-danger-bg', 'accent-warn']
        .map((name) => `--${name}`)
        .sort(),
    );
    expect(lightOverrides.get('--bg-canvas')).toBe('#F3F7F6');
    expect(lightOverrides.get('--border-active')).toBe('#004B44');
    expect(lightOverrides.get('--text-primary')).toBe('#1E2022'); // Carbon Charcoal
    expect(lightOverrides.get('--accent-primary')).toBe('#004B44'); // Deep Forest Teal
  });

  it('keeps the colour semantics: Verde Ossidiana is the active border, Ocra differs from Terracotta', () => {
    expect(dark.get('--border-active')).toBe(dark.get('--accent-primary'));
    expect(dark.get('--accent-warn')).not.toBe(dark.get('--accent-danger'));
  });

  it('carries the brand palette of Brand.md as constants, equal in both themes', () => {
    expect([dark.get('--brand-teal'), dark.get('--brand-vermilion'), dark.get('--brand-charcoal'), dark.get('--brand-sage'), dark.get('--brand-white')]).toEqual(['#004B44', '#F04E23', '#1E2022', '#DCE8E6', '#FFFFFF']);
    for (const name of lightOverrides.keys()) expect(name.startsWith('--brand-'), name).toBe(false);
  });

  it('keeps the brand Vermilion apart from Terracotta (error): different hue and a CIE76 distance of at least 35 in both themes', () => {
    for (const theme of ['dark', 'light'] as const) {
      const [l1, a1, b1] = lab(value(theme, 'accent-danger'));
      const [l2, a2, b2] = lab(value(theme, 'brand-vermilion'));
      expect(Math.hypot(l1 - l2, a1 - a2, b1 - b2), theme).toBeGreaterThanOrEqual(35);
    }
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
      ['Button.css', 'Dialog.css', 'Drawer.css', 'Menu.css', 'Select.css', 'Slider.css', 'Spinner.css', 'Switch.css', 'Tabs.css', 'Toast.css', 'Tooltip.css', 'base.css', 'icons.css', 'BrandMark.css'].sort(),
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
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />'); // the full icon set is asserted in tools/brandAssets.test.ts
    expect(read('build.mjs')).toContain('/tokens.css');
  });
});

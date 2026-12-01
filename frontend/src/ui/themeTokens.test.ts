// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  BASE_PALETTES,
  THEME_TOKENS,
  accentTheme,
  minimumDim,
  baseOfOverrides,
  checkContrast,
  contrastRatio,
  isValidOverride,
  parseColor,
  sanitizeOverrides,
} from './themeTokens';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const tokensCss = readFileSync(path.join(FRONTEND, 'public/tokens.css'), 'utf8');

function declarations(selector: string): Map<string, string> {
  const start = tokensCss.indexOf(`${selector} {`);
  const body = tokensCss.slice(tokensCss.indexOf('{', start) + 1, tokensCss.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1] ?? '', (m[2] ?? '').trim());
  return out;
}

describe('BASE_PALETTES', () => {
  it('stay equal to public/tokens.css (a theme measures contrast against them)', () => {
    const dark = declarations(':root');
    const light = new Map([...dark, ...declarations('[data-theme="light"]')]);
    for (const token of THEME_TOKENS) {
      expect(BASE_PALETTES.dark[token].toLowerCase(), token).toBe((dark.get(token) ?? '').toLowerCase());
      expect(BASE_PALETTES.light[token].toLowerCase(), token).toBe((light.get(token) ?? '').toLowerCase());
    }
  });

  it('pass their own contrast rules (the brand palettes are usable themes)', () => {
    expect(checkContrast('dark', {})).toEqual([]);
    expect(checkContrast('light', {})).toEqual([]);
  });
});

describe('parseColor', () => {
  it.each([
    ['#389882', { r: 56, g: 152, b: 130, a: 1 }],
    ['#fff', { r: 255, g: 255, b: 255, a: 1 }],
    ['rgb(1, 2, 3)', { r: 1, g: 2, b: 3, a: 1 }],
    ['rgba(1, 2, 3, 0.5)', { r: 1, g: 2, b: 3, a: 0.5 }],
    ['rgb(1 2 3 / 50%)', { r: 1, g: 2, b: 3, a: 0.5 }],
    ['rgb(100%, 0%, 0%)', { r: 255, g: 0, b: 0, a: 1 }],
  ])('reads %s', (input, want) => {
    expect(parseColor(input)).toEqual(want);
  });

  it.each(['', 'red', '#12', '#12345', 'rgb(1,2)', 'rgb(1,2,3,4,5)', 'rgba(1,2,3,2)', 'rgb(a,b,c)', 'hsl(10, 10%, 10%)', 'url(x)'])('refuses %j', (input) => {
    expect(parseColor(input)).toBeNull();
  });

  it('measures the contrast of black on white as 21', () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, { r: 255, g: 255, b: 255, a: 1 })).toBeCloseTo(21, 5);
  });
});

describe('sanitizeOverrides', () => {
  it('keeps colour tokens of the allow-list', () => {
    expect(sanitizeOverrides({ '--bg-canvas': '#101010', '--accent-primary': 'rgb(10, 200, 100)' })).toEqual({ '--bg-canvas': '#101010', '--accent-primary': 'rgb(10, 200, 100)' });
  });

  it('drops what a theme must not change: semantic colours, fonts, radii, sizes, unknown names', () => {
    const out = sanitizeOverrides({
      '--accent-danger': '#00ff00',
      '--accent-danger-bg': '#00ff00',
      '--accent-warn': '#00ff00',
      '--font-sans': 'Comic Sans',
      '--radius-md': '0px',
      '--dock-height': '10px',
      '--something': '#000000',
      'color': '#000000',
      '--text-primary': '#ffffff',
    });
    expect(out).toEqual({ '--text-primary': '#ffffff' });
  });

  it('drops values that are not colours or could load something', () => {
    expect(
      sanitizeOverrides({
        '--bg-canvas': 'url(https://x.example/a.png)',
        '--bg-surface': 'red',
        '--bg-surface-hover': '#12345',
        '--text-primary': '#fff; background: red',
        '--text-secondary': 'expression(alert(1))',
        '--border-subtle': 'image-set(x)',
      }),
    ).toEqual({});
  });

  it('refuses a translucent colour where text is measured, accepts it for tints', () => {
    expect(isValidOverride('--text-primary', 'rgba(255, 255, 255, 0.5)')).toBe(false);
    expect(isValidOverride('--bg-canvas', '#10101080')).toBe(false);
    expect(isValidOverride('--border-subtle', 'rgba(255, 255, 255, 0.1)')).toBe(true);
    expect(isValidOverride('--accent-primary-bg', '#38988230')).toBe(true);
  });

  it('ignores anything that is not an object, prototype keys and non-string values', () => {
    expect(sanitizeOverrides(null)).toEqual({});
    expect(sanitizeOverrides([])).toEqual({});
    expect(sanitizeOverrides('x')).toEqual({});
    expect(sanitizeOverrides(JSON.parse('{"__proto__": {"--bg-canvas": "#000000"}}'))).toEqual({});
    expect(sanitizeOverrides({ '--bg-canvas': 5, '--bg-surface': { a: 1 } })).toEqual({});
  });
});

describe('checkContrast', () => {
  it('flags text that cannot be read on the canvas', () => {
    const failures = checkContrast('dark', { '--text-primary': '#1c2026' });
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((f) => f.ratio < f.minimum)).toBe(true);
    expect(failures.some((f) => f.foreground === '--text-primary' && f.background === '--bg-canvas')).toBe(true);
  });

  it('measures a light canvas against the base text it was not paired with', () => {
    expect(checkContrast('dark', { '--bg-canvas': '#f2efe9', '--bg-surface': '#e7e3da', '--bg-surface-hover': '#dcd7cc' }).length).toBeGreaterThan(0);
  });

  it('asks the dark base for a readable button label on the accent (the label is painted with the canvas colour)', () => {
    expect(checkContrast('dark', { '--accent-primary': '#2a6f5f', '--border-active': '#2a6f5f' }).some((f) => f.foreground === '--bg-canvas')).toBe(true);
    expect(checkContrast('light', { '--accent-primary': '#2a6f5f', '--border-active': '#2a6f5f' }).some((f) => f.foreground === '--bg-canvas')).toBe(false);
  });
});

describe('baseOfOverrides', () => {
  it('is light only when the theme sets a light canvas', () => {
    expect(baseOfOverrides({})).toBe('dark');
    expect(baseOfOverrides({ '--accent-primary': '#ffffff' })).toBe('dark');
    expect(baseOfOverrides({ '--bg-canvas': '#f5f5f5' })).toBe('light');
    expect(baseOfOverrides({ '--bg-canvas': '#101010' })).toBe('dark');
  });
});

describe('accentTheme', () => {
  it('derives the accent, the active border and the tint from one colour', () => {
    const r = accentTheme('#4fb39a');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.overrides).toEqual({ '--accent-primary': '#4fb39a', '--border-active': '#4fb39a', '--accent-primary-bg': 'rgba(79, 179, 154, 0.14)' });
  });

  it('accepts the 3-digit form', () => {
    expect(accentTheme('#4fa').ok).toBe(true);
  });

  it.each(['', 'red', '#12', '#1234', '#gggggg', 'rgb(1,2,3)', '#4fb39a; x', '389882'])('rejects the invalid colour %j', (input) => {
    const r = accentTheme(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('format');
  });

  it('rejects an accent that disappears into the canvas, with the failing pairs', () => {
    const r = accentTheme('#1f2329');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problem).toBe('contrast');
      expect(r.failures.length).toBeGreaterThan(0);
    }
  });

  it('rejects a too dim accent for the dark button label, accepts it for the light base', () => {
    expect(accentTheme('#2e7d6b', 'dark').ok).toBe(false);
    expect(accentTheme('#2e7d6b', 'light').ok).toBe(true);
  });
});

describe('minimumDim', () => {
  const dark = { text: parseColor(BASE_PALETTES.dark['--text-secondary']) as NonNullable<ReturnType<typeof parseColor>>, canvas: parseColor(BASE_PALETTES.dark['--bg-canvas']) as NonNullable<ReturnType<typeof parseColor>> };
  const light = { text: parseColor(BASE_PALETTES.light['--text-secondary']) as NonNullable<ReturnType<typeof parseColor>>, canvas: parseColor(BASE_PALETTES.light['--bg-canvas']) as NonNullable<ReturnType<typeof parseColor>> };

  it('needs no dimming for a picture that is already quiet', () => {
    expect(minimumDim(0.01, dark.text, dark.canvas)).toBe(0);
    expect(minimumDim(0.9, light.text, light.canvas)).toBe(0);
  });

  it('asks for more dimming as the picture goes toward the colour of the text', () => {
    const quiet = minimumDim(0.05, dark.text, dark.canvas);
    const mid = minimumDim(0.3, dark.text, dark.canvas);
    expect(mid).toBeGreaterThanOrEqual(quiet);
    expect(mid).toBeGreaterThan(0);
  });

  it('never goes past the cap, even for a picture no dimming can fix', () => {
    expect(minimumDim(1, dark.text, dark.canvas)).toBe(0.8);
    expect(minimumDim(0, light.text, light.canvas)).toBe(0.8);
    expect(minimumDim(1, dark.text, dark.canvas, 4.5, 0.6)).toBe(0.6);
  });

  it('gives a dimming that really reaches the ratio when one exists', () => {
    const d = minimumDim(0.2, dark.text, dark.canvas, 3);
    const g = 255 * (1.055 * 0.2 ** (1 / 2.4) - 0.055);
    const mixed = { r: dark.canvas.r * d + g * (1 - d), g: dark.canvas.g * d + g * (1 - d), b: dark.canvas.b * d + g * (1 - d), a: 1 };
    expect(contrastRatio(dark.text, mixed)).toBeGreaterThanOrEqual(3);
  });

  it('clamps a luminance outside 0..1', () => {
    expect(minimumDim(-3, dark.text, dark.canvas)).toBe(minimumDim(0, dark.text, dark.canvas));
    expect(minimumDim(7, dark.text, dark.canvas)).toBe(minimumDim(1, dark.text, dark.canvas));
  });
});

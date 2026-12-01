/**
 * Theme tokens: what a theme (a server preset or the user's custom accent) may change, and the checks that keep it usable.
 *
 * A theme only overrides custom properties of `public/tokens.css`, never anything else. The allow-list below is the colour
 * tokens of the surfaces, borders, text and the primary accent. Deliberately NOT overridable:
 *  - `--accent-danger`, `--accent-danger-bg` and `--accent-warn`: their meaning is fixed by the brand (Terracotta = muted, exit,
 *    error; Ocra = TURN relay), a theme must not turn an error green;
 *  - fonts, radii and sizes (`--font-*`, `--radius-*`, `--dock-height`, `--header-height`): they carry layout, not colour.
 *
 * The server validates the same rules before it answers `GET /themes`; they are checked again here (the page does not trust
 * what the network brings) and a contrast check is added: a theme whose text or accent cannot be read is not applied.
 * Plain TypeScript, no React: usable from every layer.
 */

export const THEME_BASES = ['dark', 'light'] as const;
export type ThemeBase = (typeof THEME_BASES)[number];

/** The overridable tokens. */
export const THEME_TOKENS = [
  '--bg-canvas',
  '--bg-surface',
  '--bg-surface-hover',
  '--bg-overlay',
  '--border-subtle',
  '--border-strong',
  '--border-active',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent-primary',
  '--accent-primary-bg',
] as const;
export type ThemeToken = (typeof THEME_TOKENS)[number];
export type TokenMap = Partial<Record<ThemeToken, string>>;
type FullPalette = Record<ThemeToken, string>;

/** Tokens that must be opaque colours: they are painted under text and contrast is measured on them. */
const SOLID_TOKENS: ReadonlySet<ThemeToken> = new Set<ThemeToken>([
  '--bg-canvas',
  '--bg-surface',
  '--bg-surface-hover',
  '--border-active',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent-primary',
]);

/** The palettes of `public/tokens.css` (a test keeps this table equal to the stylesheet). */
export const BASE_PALETTES: Readonly<Record<ThemeBase, Readonly<FullPalette>>> = {
  dark: {
    '--bg-canvas': '#121417',
    '--bg-surface': '#1C2026',
    '--bg-surface-hover': '#242931',
    '--bg-overlay': 'rgba(18, 20, 23, 0.82)',
    '--border-subtle': 'rgba(242, 239, 233, 0.08)',
    '--border-strong': 'rgba(242, 239, 233, 0.16)',
    '--border-active': '#389882',
    '--text-primary': '#F2EFE9',
    '--text-secondary': '#A39E93',
    '--text-muted': '#6E6A61',
    '--accent-primary': '#389882',
    '--accent-primary-bg': 'rgba(56, 152, 130, 0.14)',
  },
  light: {
    '--bg-canvas': '#F2EFE9',
    '--bg-surface': '#E7E3DA',
    '--bg-surface-hover': '#DCD7CC',
    '--bg-overlay': 'rgba(242, 239, 233, 0.88)',
    '--border-subtle': 'rgba(18, 20, 23, 0.10)',
    '--border-strong': 'rgba(18, 20, 23, 0.20)',
    '--border-active': '#2E7D6B',
    '--text-primary': '#121417',
    '--text-secondary': '#524F49',
    '--text-muted': '#7D7970',
    '--accent-primary': '#2E7D6B',
    '--accent-primary-bg': 'rgba(46, 125, 107, 0.12)',
  },
};

/** Most overrides one theme may carry (there are `THEME_TOKENS.length` tokens to override). */
export const THEME_MAX_TOKENS = THEME_TOKENS.length;

// ------------------------------------------------------------------------------------------------ colours

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC = /^rgba?\(\s*([^)]*?)\s*\)$/i;
const NUMBER = /^[+]?(?:\d+\.?\d*|\.\d+)$/;

const byte = (n: number): number => Math.min(255, Math.max(0, Math.round(n)));

/** Reads `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(r, g, b)`, `rgba(r, g, b, a)` (comma or space syntax, alpha as a number or a percentage). */
export function parseColor(value: string): Rgba | null {
  const v = value.trim();
  const hex = HEX.exec(v);
  if (hex !== null) {
    let digits = hex[1] ?? '';
    if (digits.length <= 4) digits = Array.from(digits, (c) => c + c).join('');
    const n = (at: number): number => parseInt(digits.slice(at, at + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: digits.length === 8 ? n(6) / 255 : 1 };
  }
  const fn = FUNC.exec(v);
  if (fn === null) return null;
  const parts = (fn[1] ?? '').split(/\s*[,/]\s*|\s+/).filter((p) => p !== '');
  if (parts.length < 3 || parts.length > 4) return null;
  const channels: number[] = [];
  for (const part of parts.slice(0, 3)) {
    const percent = part.endsWith('%');
    const raw = percent ? part.slice(0, -1) : part;
    if (!NUMBER.test(raw)) return null;
    channels.push(byte(percent ? (Number(raw) / 100) * 255 : Number(raw)));
  }
  let a = 1;
  if (parts.length === 4) {
    const part = parts[3] ?? '';
    const percent = part.endsWith('%');
    const raw = percent ? part.slice(0, -1) : part;
    if (!NUMBER.test(raw)) return null;
    a = percent ? Number(raw) / 100 : Number(raw);
    if (a < 0 || a > 1) return null;
  }
  return { r: channels[0] ?? 0, g: channels[1] ?? 0, b: channels[2] ?? 0, a };
}

const channelLuminance = (c: number): number => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance (alpha ignored: callers pass opaque colours). */
export function relativeLuminance(c: Rgba): number {
  return 0.2126 * channelLuminance(c.r) + 0.7152 * channelLuminance(c.g) + 0.0722 * channelLuminance(c.b);
}

/** WCAG contrast ratio of two opaque colours (1 to 21). */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// ------------------------------------------------------------------------------------------------ overrides

const TOKEN_NAME = /^--[A-Za-z0-9_-]{1,64}$/;
const VALUE_CHARS = /^[A-Za-z0-9#%.,()/_+ -]{1,128}$/;
const FORBIDDEN = ['url(', 'expression(', 'image-set(', 'src('];
const ALLOWED: ReadonlySet<string> = new Set(THEME_TOKENS);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** True for one token override that may be applied: an allowed name and a colour (opaque where it must be). */
export function isValidOverride(name: string, value: unknown): value is string {
  if (typeof value !== 'string' || !TOKEN_NAME.test(name) || !ALLOWED.has(name) || !VALUE_CHARS.test(value)) return false;
  const lower = value.toLowerCase();
  if (FORBIDDEN.some((f) => lower.includes(f))) return false;
  const color = parseColor(value);
  if (color === null) return false;
  return !SOLID_TOKENS.has(name as ThemeToken) || color.a === 1;
}

/** Keeps the valid overrides of an untrusted object and drops the rest (unknown token, not a colour, `url(`, a translucent text colour). */
export function sanitizeOverrides(raw: unknown): TokenMap {
  const out: TokenMap = {};
  if (!isRecord(raw)) return out;
  for (const token of THEME_TOKENS) {
    if (!Object.hasOwn(raw, token)) continue;
    const value = raw[token];
    if (isValidOverride(token, value)) out[token] = value.trim();
  }
  return out;
}

/** The palette a theme gives: the base with the overrides on top. */
export function resolvePalette(base: ThemeBase, overrides: TokenMap): FullPalette {
  return { ...BASE_PALETTES[base], ...overrides };
}

/** Light or dark: the base whose component rules (`[data-theme='light']`) a theme with these overrides needs. A theme that sets its canvas colour is judged by it. */
export function baseOfOverrides(overrides: TokenMap): ThemeBase {
  const canvas = overrides['--bg-canvas'];
  const color = canvas === undefined ? null : parseColor(canvas);
  return color !== null && relativeLuminance(color) > 0.4 ? 'light' : 'dark';
}

// ------------------------------------------------------------------------------------------------ contrast

export interface ContrastRule {
  readonly foreground: ThemeToken;
  readonly background: ThemeToken;
  readonly minimum: number;
  /** Rule that only applies to one base (the primary button of the dark theme paints its label with the canvas colour). */
  readonly onlyBase?: ThemeBase;
}

/** WCAG 2.2: 4.5 for text, 3 for glyphs, indicators and focus rings. */
export const CONTRAST_RULES: readonly ContrastRule[] = [
  { foreground: '--text-primary', background: '--bg-canvas', minimum: 4.5 },
  { foreground: '--text-primary', background: '--bg-surface', minimum: 4.5 },
  { foreground: '--text-primary', background: '--bg-surface-hover', minimum: 4.5 },
  { foreground: '--text-secondary', background: '--bg-canvas', minimum: 4.5 },
  { foreground: '--text-secondary', background: '--bg-surface', minimum: 4.5 },
  { foreground: '--text-secondary', background: '--bg-surface-hover', minimum: 4.5 },
  { foreground: '--text-muted', background: '--bg-canvas', minimum: 3 },
  { foreground: '--text-muted', background: '--bg-surface', minimum: 3 },
  { foreground: '--accent-primary', background: '--bg-canvas', minimum: 3 },
  { foreground: '--accent-primary', background: '--bg-surface', minimum: 3 },
  { foreground: '--border-active', background: '--bg-canvas', minimum: 3 },
  { foreground: '--border-active', background: '--bg-surface', minimum: 3 },
  { foreground: '--bg-canvas', background: '--accent-primary', minimum: 4.5, onlyBase: 'dark' },
];

export interface ContrastFailure {
  foreground: ThemeToken;
  background: ThemeToken;
  ratio: number;
  minimum: number;
}

/** Measures the rules on the palette a theme gives. Empty = usable. */
export function checkContrast(base: ThemeBase, overrides: TokenMap): ContrastFailure[] {
  const palette = resolvePalette(base, overrides);
  const failures: ContrastFailure[] = [];
  for (const rule of CONTRAST_RULES) {
    if (rule.onlyBase !== undefined && rule.onlyBase !== base) continue;
    const fg = parseColor(palette[rule.foreground]);
    const bg = parseColor(palette[rule.background]);
    if (fg === null || bg === null) {
      failures.push({ foreground: rule.foreground, background: rule.background, ratio: 0, minimum: rule.minimum });
      continue;
    }
    const ratio = contrastRatio(fg, bg);
    if (ratio < rule.minimum) failures.push({ foreground: rule.foreground, background: rule.background, ratio, minimum: rule.minimum });
  }
  return failures;
}

// ------------------------------------------------------------------------------------------------ text over a picture

const toSrgb = (linear: number): number => 255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055);

/**
 * The least dimming (0 to `max`, steps of 5 %) that keeps `text` readable (`ratio`) on a picture of average relative luminance
 * `imageLuminance` (0 to 1) covered with the canvas colour at that opacity. The picture is taken as a flat grey of that luminance (the plain
 * average is what is known); `max` is returned when even the most dimming is not enough.
 */
export function minimumDim(imageLuminance: number, text: Rgba, canvas: Rgba, ratio = 4.5, max = 0.8): number {
  const g = toSrgb(Math.min(1, Math.max(0, imageLuminance)));
  for (let d = 0; d <= max + 1e-9; d += 0.05) {
    const mixed: Rgba = { r: canvas.r * d + g * (1 - d), g: canvas.g * d + g * (1 - d), b: canvas.b * d + g * (1 - d), a: 1 };
    if (contrastRatio(text, mixed) >= ratio) return Math.round(d * 100) / 100;
  }
  return max;
}

// ------------------------------------------------------------------------------------------------ custom accent

export const ACCENT_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export type AccentProblem = 'format' | 'contrast';

export type AccentResult = { ok: true; overrides: TokenMap } | { ok: false; problem: AccentProblem; failures: ContrastFailure[] };

/** The overrides of a custom theme: one accent colour (`#rgb` or `#rrggbb`) that drives the primary accent, the active border and its tint. */
export function accentTheme(hex: string, base: ThemeBase = 'dark'): AccentResult {
  const value = hex.trim();
  const color = ACCENT_PATTERN.test(value) ? parseColor(value) : null;
  if (color === null) return { ok: false, problem: 'format', failures: [] };
  const tint = base === 'dark' ? 0.14 : 0.12;
  const overrides: TokenMap = {
    '--accent-primary': value,
    '--border-active': value,
    '--accent-primary-bg': `rgba(${String(color.r)}, ${String(color.g)}, ${String(color.b)}, ${String(tint)})`,
  };
  const failures = checkContrast(base, overrides);
  return failures.length === 0 ? { ok: true, overrides } : { ok: false, problem: 'contrast', failures };
}

// ------------------------------------------------------------------------------------------------ the document

export interface ThemeApplier {
  /** Sets `data-theme` and the overrides on the root element; the overrides of the previous call are removed first. */
  apply(base: ThemeBase, overrides: TokenMap): void;
  /** Removes the overrides and leaves the dark default. */
  clear(): void;
}

/** Applies a theme to `root` (`<html>`): the attribute chooses the base palette of tokens.css, inline custom properties override it. */
export function createThemeApplier(root: HTMLElement): ThemeApplier {
  let applied: ThemeToken[] = [];
  const removeOverrides = (): void => {
    for (const token of applied) root.style.removeProperty(token);
    applied = [];
  };
  return {
    apply(base, overrides) {
      removeOverrides();
      root.setAttribute('data-theme', base);
      for (const token of THEME_TOKENS) {
        const value = overrides[token];
        if (value === undefined || !isValidOverride(token, value)) continue;
        root.style.setProperty(token, value);
        applied.push(token);
      }
    },
    clear() {
      removeOverrides();
      root.setAttribute('data-theme', 'dark');
    },
  };
}

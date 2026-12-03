// @vitest-environment node
/**
 * WCAG 2.2 AA contrast of what the primitives actually render.
 *
 * The test does not trust a hand-written list of colour pairs: it parses the stylesheets of `src/ui`, resolves the
 * cascade for a described element (selectors, specificity, order, `[data-theme='light']` ancestors, :hover and
 * :focus-visible, pseudo-elements) against the tokens of `public/tokens.css` for each theme, composites translucent
 * grounds (rgba tokens, the hover tint) and measures the declared foreground against the resulting ground.
 *   - text: 4.5:1;  glyphs, indicators, focus rings, kind stripes: 3:1.
 * Disabled controls are exempt (WCAG), hairline container borders are not information. Set AEDES_CONTRAST_REPORT=1
 * to print the table of ratios.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(path.join(FRONTEND, relative), 'utf8');

// ----------------------------------------------------------------------------------------------- colours
interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}
type Theme = 'dark' | 'light';

function parseDeclarations(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<![\w-])(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(match[1] ?? '', (match[2] ?? '').trim());
  return out;
}
function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
}
const tokensCss = read('public/tokens.css');
const darkTokens = parseDeclarations(block(tokensCss, ':root'));
const lightTokens = new Map([...darkTokens, ...parseDeclarations(block(tokensCss, '[data-theme="light"]'))]);

function parseColor(value: string): Rgba {
  const v = value.trim();
  if (v === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex !== null) {
    const n = parseInt(hex[1] ?? '', 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const fn = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (fn !== null) return { r: Number(fn[1]), g: Number(fn[2]), b: Number(fn[3]), a: fn[4] === undefined ? 1 : Number(fn[4]) };
  throw new Error(`unsupported colour: ${value}`);
}
const over = (top: Rgba, bottom: Rgba): Rgba => ({
  r: top.r * top.a + bottom.r * (1 - top.a),
  g: top.g * top.a + bottom.g * (1 - top.a),
  b: top.b * top.a + bottom.b * (1 - top.a),
  a: 1,
});
function luminance(c: Rgba): number {
  const [r, g, b] = [c.r, c.g, c.b].map((channel) => {
    const x = channel / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** A declared value to a colour: `var(--token)`, `transparent`, or a gradient (its first token). `null` = inherit / none. */
function valueColor(value: string, theme: Theme): Rgba | null {
  const tokens = theme === 'dark' ? darkTokens : lightTokens;
  const v = value.trim();
  if (v === 'inherit' || v === 'currentcolor' || v === 'none' || v === 'initial') return null;
  const variable = /var\(\s*(--[\w-]+)\s*\)/.exec(v);
  if (variable !== null) {
    const token = tokens.get(variable[1] ?? '');
    if (token === undefined) throw new Error(`unknown token ${variable[1]}`);
    return parseColor(token);
  }
  return parseColor(v);
}

// ----------------------------------------------------------------------------------------------- css rules
interface Rule {
  selectors: string[];
  decls: Map<string, string>;
  order: number;
  file: string;
}

function splitTopLevel(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth += 1;
    if (ch === ')' || ch === ']') depth -= 1;
    if (ch === separator && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

function matchingBrace(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error('unbalanced braces');
}

let ruleOrder = 0;
function parseRules(css: string, file: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] ?? '')) i += 1;
    if (i >= text.length) break;
    const open = text.indexOf('{', i);
    const semicolon = text.indexOf(';', i);
    if (text[i] === '@') {
      if (semicolon >= 0 && (open < 0 || semicolon < open)) i = semicolon + 1; // @import
      else i = matchingBrace(text, open) + 1; // @media, @keyframes: not part of the resting state
      continue;
    }
    const close = matchingBrace(text, open);
    const decls = new Map<string, string>();
    for (const declaration of splitTopLevel(text.slice(open + 1, close), ';')) {
      const colon = declaration.indexOf(':');
      if (colon > 0) decls.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
    }
    rules.push({ selectors: splitTopLevel(text.slice(i, open), ','), decls, order: (ruleOrder += 1), file });
    i = close + 1;
  }
  return rules;
}

const cssFiles = readdirSync(path.join(FRONTEND, 'src/ui'))
  .filter((name) => name.endsWith('.css'))
  .sort((a, b) => (a === 'base.css' ? -1 : b === 'base.css' ? 1 : a.localeCompare(b)));
const RULES = cssFiles.flatMap((name) => parseRules(read(`src/ui/${name}`), name));

// ----------------------------------------------------------------------------------------------- selector matching
interface NodeSpec {
  /** Element name; default `span`. Only `html` is ever matched by a type selector of the stylesheets (`body` is not modelled: see measure()). */
  tag?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  /** `::after`, `::-moz-range-thumb`, ...: this node is a pseudo-element of the previous node. */
  pseudo?: string;
  /** Interaction state of THIS node, set by measure(): hover reaches every node of the chain, focus only the focused one. */
  state?: State;
}
type State = 'base' | 'hover' | 'focus';

/** Splits `a.b[c] > d:hover::after` into compounds and combinators (top level only). */
function tokenizeSelector(selector: string): { compounds: string[]; combinators: (' ' | '>')[] } {
  const compounds: string[] = [];
  const combinators: (' ' | '>')[] = [];
  let depth = 0;
  let current = '';
  let pending: ' ' | '>' | null = null;
  const flush = () => {
    if (current !== '') {
      if (compounds.length > 0) combinators.push(pending ?? ' ');
      compounds.push(current);
      current = '';
      pending = null;
    }
  };
  for (const ch of selector.trim()) {
    if (ch === '(' || ch === '[') depth += 1;
    if (ch === ')' || ch === ']') depth -= 1;
    if (depth === 0 && ch === '>') {
      flush();
      pending = '>';
    } else if (depth === 0 && /\s/.test(ch)) flush();
    else current += ch;
  }
  flush();
  return { compounds, combinators };
}

const SIMPLE = /::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|\.[\w-]+|\[[^\]]+\]|[\w*]+/g;

function matchSimple(token: string, node: NodeSpec): boolean {
  if (token.startsWith('::')) return false; // handled by the caller
  if (token.startsWith('.')) return (node.classes ?? []).includes(token.slice(1));
  if (token.startsWith('[')) {
    const m = /^\[([\w-]+)(?:=['"]?([^'"\]]*)['"]?)?\]$/.exec(token);
    if (m === null) throw new Error(`unsupported attribute selector ${token}`);
    const actual = node.attrs?.[m[1] ?? ''];
    return m[2] === undefined ? actual !== undefined : actual === m[2];
  }
  if (token.startsWith(':')) {
    const name = /^:([\w-]+)/.exec(token)?.[1] ?? '';
    if (name === 'root') return node.tag === 'html';
    if (name === 'hover') return node.state === 'hover';
    if (name === 'focus-visible') return node.state === 'focus';
    if (name === 'disabled' || name === 'dir' || name === 'first-child' || name === 'last-child') return false;
    if (name === 'not') {
      const args = splitTopLevel(token.slice(5, -1), ',');
      return !args.some((arg) => (arg.match(SIMPLE) ?? []).every((t) => matchSimple(t, node)));
    }
    throw new Error(`unsupported pseudo-class ${token}`);
  }
  if (token === '*') return true;
  return token === (node.tag ?? 'span'); // type selectors (html, body, button...) match only a node of that name
}

function matchCompound(compound: string, node: NodeSpec): boolean {
  return (compound.match(SIMPLE) ?? []).every((token) => matchSimple(token, node));
}

function specificity(selector: string): number {
  // classes + attributes + pseudo-classes (a :not() counts its single simple argument, i.e. one)
  return (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?/g) ?? []).length;
}

/** Does `selector` apply to the last node of `chain` (a pseudo-element node counts as the target)? */
function selectorMatches(selector: string, chain: readonly NodeSpec[]): boolean {
  const { compounds, combinators } = tokenizeSelector(selector);
  if (compounds.length === 0) return false;
  const target = chain[chain.length - 1];
  if (target === undefined) return false;

  // split the pseudo-element off the last compound
  let lastCompound = compounds[compounds.length - 1] ?? '';
  const selectorPseudo = /::[\w-]+/.exec(lastCompound)?.[0];
  if (selectorPseudo !== undefined) lastCompound = lastCompound.replace(selectorPseudo, '');
  if (selectorPseudo !== target.pseudo) return false;
  const elementChain = target.pseudo === undefined ? chain : chain.slice(0, -1);
  const element = elementChain[elementChain.length - 1];
  if (element === undefined) return false;
  // a pseudo-element shares the interaction state of its element
  const subject: NodeSpec = target.pseudo === undefined ? element : { ...element, state: target.state ?? element.state ?? 'base' };
  if (!matchCompound(lastCompound === '' ? '*' : lastCompound, subject)) return false;

  const matchFrom = (compoundIndex: number, chainIndex: number): boolean => {
    if (compoundIndex < 0) return true;
    const compound = compounds[compoundIndex] ?? '';
    const combinator = combinators[compoundIndex] ?? ' ';
    // `combinator` joins compound[compoundIndex] and compound[compoundIndex + 1]
    const candidates = combinator === '>' ? [chainIndex] : Array.from({ length: chainIndex + 1 }, (_, k) => chainIndex - k);
    return candidates.some((candidate) => {
      const node = elementChain[candidate];
      return node !== undefined && matchCompound(compound, node) && matchFrom(compoundIndex - 1, candidate - 1);
    });
  };
  return matchFrom(compounds.length - 2, elementChain.length - 2);
}

type Property = 'color' | 'background' | 'tint' | 'outline' | 'overlay' | 'stripe' | 'border';
function declaredColor(rule: Rule, property: Property, theme: Theme): { value: Rgba | null } | undefined {
  const get = (name: string) => rule.decls.get(name);
  switch (property) {
    case 'color': {
      const v = get('color');
      return v === undefined ? undefined : { value: valueColor(v, theme) };
    }
    case 'background': {
      const v = get('background-color') ?? get('background');
      if (v === undefined) return undefined;
      const gradient = /^linear-gradient\([^,]+,\s*(var\([^)]*\))/.exec(v);
      return { value: valueColor(gradient === null ? v : (gradient[1] ?? v), theme) };
    }
    case 'tint': {
      // `background-image: linear-gradient(var(--x), var(--x))` is how a translucent tint is laid over an opaque colour
      const v = get('background-image');
      if (v === undefined) return undefined;
      const gradient = /^linear-gradient\(\s*(var\([^)]*\))\s*,\s*var\([^)]*\)\s*\)$/.exec(v);
      return { value: gradient === null ? null : valueColor(gradient[1] ?? '', theme) };
    }
    case 'outline': {
      const v = get('outline-color') ?? get('outline');
      if (v === undefined) return undefined;
      const token = /var\([^)]*\)\s*$/.exec(v)?.[0];
      return { value: valueColor(token ?? v, theme) };
    }
    case 'overlay': {
      const v = get('box-shadow');
      if (v === undefined) return undefined;
      const inset = /^inset 0 0 0 100vmax (var\([^)]*\))$/.exec(v); // the hover tint
      return { value: inset === null ? null : valueColor(inset[1] ?? '', theme) };
    }
    case 'stripe': {
      const v = get('border-inline-start-color');
      return v === undefined ? undefined : { value: valueColor(v, theme) };
    }
    case 'border': {
      const v = get('border-color') ?? get('border');
      if (v === undefined) return undefined;
      const token = /var\([^)]*\)\s*$/.exec(v)?.[0];
      return { value: valueColor(token ?? v, theme) };
    }
  }
}

/** The winning declaration (specificity, then source order) of a property for the last node of the chain. */
function resolve(chain: readonly NodeSpec[], property: Property, theme: Theme): Rgba | null | undefined {
  let best: { key: number; value: Rgba | null } | undefined;
  for (const rule of RULES) {
    for (const selector of rule.selectors) {
      if (!selectorMatches(selector, chain)) continue;
      const declared = declaredColor(rule, property, theme);
      if (declared === undefined) continue;
      const key = specificity(selector) * 1_000_000 + rule.order;
      if (best === undefined || key > best.key) best = { key, value: declared.value };
    }
  }
  return best === undefined ? undefined : best.value;
}

// ----------------------------------------------------------------------------------------------- measuring
type Measure = 'text' | 'fill' | 'outline-outside' | 'outline-inside' | 'stripe' | 'border';
interface Scenario {
  name: string;
  /** Ancestors first, the described element (or its pseudo-element) last. */
  chain: NodeSpec[];
  measure: Measure;
  states?: State[];
  /** Threshold override: glyphs and indicators are non-text content (3:1). Default 4.5 for text. */
  min?: number;
  /** Index in `chain` of the element that holds keyboard focus (a menu item for its check mark). Default: the last element. */
  focusAt?: number;
}

const SURFACES = ['bg-canvas', 'bg-surface', 'bg-surface-hover', 'bg-overlay'] as const;
const FOREGROUND_TEXT = 'text-primary';

interface Measurement {
  scenario: string;
  theme: Theme;
  surface: string;
  state: State;
  fg: Rgba;
  bg: Rgba;
  ratio: number;
  min: number;
}

/** The page ground behind a component: a surface token (the translucent overlay is composited over the canvas). */
function pageGround(theme: Theme, surface: (typeof SURFACES)[number]): Rgba {
  const tokens = theme === 'dark' ? darkTokens : lightTokens;
  const ground = parseColor(tokens.get(`--${surface}`) ?? '');
  return ground.a < 1 ? over(ground, parseColor(tokens.get('--bg-canvas') ?? '')) : ground;
}

function measure(scenario: Scenario, theme: Theme, surface: (typeof SURFACES)[number], state: State): Measurement {
  const tokens = theme === 'dark' ? darkTokens : lightTokens;
  const page = pageGround(theme, surface);
  const root: NodeSpec = { tag: 'html', attrs: theme === 'light' ? { 'data-theme': 'light' } : {}, state: 'base' };
  // Interaction: a hovered pointer hovers the whole chain; keyboard focus is on exactly one element (and its pseudo-element).
  const elementIndexes = scenario.chain.map((node, k) => (node.pseudo === undefined ? k : -1)).filter((k) => k >= 0);
  const focusIndex = scenario.focusAt ?? elementIndexes[elementIndexes.length - 1] ?? 0;
  const nodes = scenario.chain.map((node, k): NodeSpec => {
    const owner = node.pseudo === undefined ? k : k - 1;
    return { ...node, tag: node.tag ?? 'span', state: state === 'hover' ? 'hover' : state === 'focus' && owner === focusIndex ? 'focus' : 'base' };
  });
  const full: NodeSpec[] = [root, ...nodes];

  let ground = page; // what is painted behind the node being examined
  let color = parseColor(tokens.get(`--${FOREGROUND_TEXT}`) ?? ''); // body { color } is inherited by everything
  let parentGround = page;
  for (let i = 1; i < full.length; i += 1) {
    const node = full[i] as NodeSpec;
    const prefix = full.slice(0, i + 1);
    const isTarget = i === full.length - 1;
    parentGround = ground;
    if (node.pseudo !== undefined && !isTarget) continue;
    let own = ground;
    const background = resolve(prefix, 'background', theme);
    if (background !== undefined && background !== null) own = over(background, own);
    const tint = resolve(prefix, 'tint', theme);
    if (tint !== undefined && tint !== null) own = over(tint, own);
    const overlay = resolve(prefix, 'overlay', theme);
    if (overlay !== undefined && overlay !== null) own = over(overlay, own);
    const declaredColorValue = resolve(prefix, 'color', theme);
    if (declaredColorValue !== undefined && declaredColorValue !== null) color = declaredColorValue;
    ground = own;
  }

  const target = full;
  switch (scenario.measure) {
    case 'text':
      return { scenario: scenario.name, theme, surface, state, fg: color, bg: ground, ratio: ratio(color, ground), min: scenario.min ?? 4.5 };
    case 'border': {
      const line = resolve(target, 'border', theme);
      if (line === undefined || line === null) throw new Error(`${scenario.name}: no border colour declared`);
      return { scenario: scenario.name, theme, surface, state, fg: line, bg: parentGround, ratio: ratio(line, parentGround), min: 3 };
    }
    case 'fill': {
      const painted = resolve(target, 'background', theme);
      if (painted === undefined || painted === null) throw new Error(`${scenario.name}: no background declared`);
      const fg = over(painted, parentGround);
      return { scenario: scenario.name, theme, surface, state, fg, bg: parentGround, ratio: ratio(fg, parentGround), min: 3 };
    }
    case 'stripe': {
      const stripe = resolve(target, 'stripe', theme);
      if (stripe === undefined || stripe === null) throw new Error(`${scenario.name}: no stripe colour declared`);
      return { scenario: scenario.name, theme, surface, state, fg: stripe, bg: parentGround, ratio: ratio(stripe, parentGround), min: 3 };
    }
    case 'outline-outside':
    case 'outline-inside': {
      const ring = resolve(target, 'outline', theme);
      if (ring === undefined || ring === null) throw new Error(`${scenario.name}: no outline declared in state ${state}`);
      const behind = scenario.measure === 'outline-inside' ? ground : parentGround;
      return { scenario: scenario.name, theme, surface, state, fg: ring, bg: behind, ratio: ratio(ring, behind), min: 3 };
    }
  }
}

const button = (variant: string, extra: string[] = [], attrs?: Record<string, string>): NodeSpec => ({
  classes: ['ae-button', `ae-button--${variant}`, ...extra],
  ...(attrs === undefined ? {} : { attrs }),
});
const toast = (kind: string): NodeSpec => ({ classes: ['ae-toast', `ae-toast--${kind}`] });

const ALL: State[] = ['base', 'hover', 'focus'];
const SCENARIOS: Scenario[] = [
  // ---- Button (text) and its focus ring
  ...['secondary', 'ghost', 'primary', 'danger'].flatMap((variant): Scenario[] => [
    { name: `Button ${variant} label`, chain: [button(variant)], measure: 'text', states: ALL },
    { name: `Button ${variant} focus ring`, chain: [button(variant)], measure: 'outline-outside', states: ['focus'] },
  ]),
  { name: 'Button secondary pressed label', chain: [button('secondary', [], { 'aria-pressed': 'true' })], measure: 'text', states: ALL },
  { name: 'Button ghost pressed label', chain: [button('ghost', [], { 'aria-pressed': 'true' })], measure: 'text', states: ALL },
  // ---- IconButton glyphs (3:1), neutral and semantic tones, pressed or not
  ...[undefined, 'danger', 'active'].flatMap((tone): Scenario[] =>
    [undefined, { 'aria-pressed': 'true' }].map((attrs) => ({
      name: `IconButton ghost${tone === undefined ? '' : ` tone-${tone}`}${attrs === undefined ? '' : ' pressed'} glyph`,
      chain: [button('ghost', ['ae-button--icon', ...(tone === undefined ? [] : [`ae-button--tone-${tone}`])], attrs)],
      measure: 'text' as const,
      min: 3,
      states: ALL,
    })),
  ),
  // ---- Menu
  { name: 'MenuItem label', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item'] }], measure: 'text', states: ALL },
  { name: 'MenuItem danger label', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item', 'ae-menu__item--danger'] }], measure: 'text', states: ALL },
  { name: 'MenuItem danger glyph', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item', 'ae-menu__item--danger'] }, { classes: ['ae-menu__icon'] }], measure: 'text', min: 3, states: ALL, focusAt: 1 },
  { name: 'MenuItem shortcut', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item'] }, { classes: ['ae-menu__shortcut'] }], measure: 'text', states: ALL, focusAt: 1 },
  { name: 'MenuCheckboxItem check mark', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item'] }, { classes: ['ae-menu__check'] }], measure: 'text', min: 3, states: ALL, focusAt: 1 },
  { name: 'MenuItem focus ring', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item'] }], measure: 'outline-inside', states: ['focus'] },
  // ---- Tabs
  { name: 'Tab (unselected) label', chain: [{ classes: ['ae-tabs__list'] }, { classes: ['ae-tabs__tab'], attrs: { 'aria-selected': 'false' } }], measure: 'text', states: ['base', 'hover'] },
  { name: 'Tab (selected) label', chain: [{ classes: ['ae-tabs__list'] }, { classes: ['ae-tabs__tab'], attrs: { 'aria-selected': 'true' } }], measure: 'text', states: ['base', 'hover'] },
  { name: 'Tab selected indicator', chain: [{ classes: ['ae-tabs__list'] }, { classes: ['ae-tabs__tab'], attrs: { 'aria-selected': 'true' } }, { pseudo: '::after' }], measure: 'fill', states: ['base'] },
  { name: 'Tab focus ring', chain: [{ classes: ['ae-tabs__list'] }, { classes: ['ae-tabs__tab'], attrs: { 'aria-selected': 'true' } }], measure: 'outline-inside', states: ['focus'] },
  { name: 'Tab panel focus ring', chain: [{ classes: ['ae-tabs__panel'] }], measure: 'outline-outside', states: ['focus'] },
  // ---- Dialog / Drawer / Tooltip / Select
  { name: 'Dialog title', chain: [{ classes: ['ae-dialog-backdrop'] }, { classes: ['ae-dialog'] }, { classes: ['ae-dialog__header'] }, { classes: ['ae-dialog__title'] }], measure: 'text' },
  { name: 'Dialog description', chain: [{ classes: ['ae-dialog-backdrop'] }, { classes: ['ae-dialog'] }, { classes: ['ae-dialog__description'] }], measure: 'text' },
  { name: 'Drawer title', chain: [{ classes: ['ae-drawer'] }, { classes: ['ae-drawer__header'] }, { classes: ['ae-drawer__title'] }], measure: 'text' },
  { name: 'Tooltip text', chain: [{ classes: ['ae-tooltip'] }], measure: 'text' },
  { name: 'Select text', chain: [{ classes: ['ae-select'] }, { classes: ['ae-select__control'] }], measure: 'text', states: ALL },
  { name: 'Select focus ring', chain: [{ classes: ['ae-select'] }, { classes: ['ae-select__control'] }], measure: 'outline-outside', states: ['focus'] },
  { name: 'Select chevron', chain: [{ classes: ['ae-select'] }, { classes: ['ae-select__chevron'] }], measure: 'text', min: 3 },
  // ---- Toast: text, glyph and kind stripe per kind
  ...['info', 'success', 'warning', 'error'].flatMap((kind): Scenario[] => [
    { name: `Toast ${kind} title`, chain: [{ classes: ['ae-toast-viewport'] }, toast(kind), { classes: ['ae-toast__content'] }, { classes: ['ae-toast__title'] }], measure: 'text' },
    { name: `Toast ${kind} message`, chain: [{ classes: ['ae-toast-viewport'] }, toast(kind), { classes: ['ae-toast__content'] }, { classes: ['ae-toast__message'] }], measure: 'text' },
    { name: `Toast ${kind} glyph`, chain: [{ classes: ['ae-toast-viewport'] }, toast(kind), { classes: ['ae-toast__icon'] }], measure: 'text', min: 3 },
    // The error stripe is Terracotta in both themes and is NOT measured: it repeats what the glyph, the text and
    // role="alert" already say (not information on its own, WCAG 1.4.11 does not apply). It is asserted below instead.
    ...(kind === 'error' ? [] : [{ name: `Toast ${kind} stripe`, chain: [{ classes: ['ae-toast-viewport'] }, toast(kind)], measure: 'stripe' as const }]),
  ]),
  { name: 'Toast action (ghost Button)', chain: [{ classes: ['ae-toast-viewport'] }, toast('info'), { classes: ['ae-toast__actions'] }, button('ghost', ['ae-button--sm'])], measure: 'text', states: ALL },
  // ---- Switch
  ...(['true', 'false'] as const).flatMap((checked): Scenario[] => [
    // the outline of the track is what identifies the control: its border when off, its fill when on
    { name: `Switch track (checked=${checked})`, chain: [{ classes: ['ae-switch'] }, { classes: ['ae-switch__control'], attrs: { 'aria-checked': checked } }], measure: checked === 'true' ? 'fill' : 'border' },
    { name: `Switch thumb (checked=${checked})`, chain: [{ classes: ['ae-switch'] }, { classes: ['ae-switch__control'], attrs: { 'aria-checked': checked } }, { classes: ['ae-switch__thumb'] }], measure: 'fill' },
  ]),
  { name: 'Switch focus ring', chain: [{ classes: ['ae-switch'] }, { classes: ['ae-switch__control'] }], measure: 'outline-outside', states: ['focus'] },
  // ---- Slider (Firefox and WebKit parts)
  { name: 'Slider thumb (WebKit)', chain: [{ classes: ['ae-slider'] }, { pseudo: '::-webkit-slider-thumb' }], measure: 'fill' },
  { name: 'Slider filled track (WebKit)', chain: [{ classes: ['ae-slider'] }, { pseudo: '::-webkit-slider-runnable-track' }], measure: 'fill' },
  { name: 'Slider thumb (Firefox)', chain: [{ classes: ['ae-slider'] }, { pseudo: '::-moz-range-thumb' }], measure: 'fill' },
  { name: 'Slider filled track (Firefox)', chain: [{ classes: ['ae-slider'] }, { pseudo: '::-moz-range-progress' }], measure: 'fill' },
  { name: 'Slider thumb focus ring (WebKit)', chain: [{ classes: ['ae-slider'] }, { pseudo: '::-webkit-slider-thumb' }], measure: 'outline-outside', states: ['focus'] },
];

const MEASUREMENTS: Measurement[] = SCENARIOS.flatMap((scenario) =>
  (['dark', 'light'] as const).flatMap((theme) => SURFACES.flatMap((surface) => (scenario.states ?? ['base']).map((state) => measure(scenario, theme, surface, state)))),
);

const hexOf = (c: Rgba) => `#${[c.r, c.g, c.b].map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;

describe('contrast of what the primitives render (resolved from the stylesheets)', () => {
  it('resolves the cascade for every described element (sanity of the resolver itself)', () => {
    // the light primary button must pick the light override, the dark one the token fill
    const primary = SCENARIOS.find((s) => s.name === 'Button primary label') as Scenario;
    expect(hexOf(measure(primary, 'dark', 'bg-canvas', 'base').bg)).toBe('#3db8a5');
    expect(hexOf(measure(primary, 'light', 'bg-canvas', 'base').bg)).toBe('#004b44'); // Deep Forest Teal, the same solid fill
    // pressed + danger keeps the Terracotta tint (specificity beats [aria-pressed])
    const muted = SCENARIOS.find((s) => s.name === 'IconButton ghost tone-danger pressed glyph') as Scenario;
    const mutedDark = measure(muted, 'dark', 'bg-surface', 'base');
    expect(hexOf(mutedDark.fg)).toBe('#e8707a');
    expect(mutedDark.bg.r).toBeGreaterThan(mutedDark.bg.b + 8); // reddish ground: the danger tint, not the neutral hover grey
    // an unknown scenario selector must not silently pass: every measurement produced a finite ratio
    expect(MEASUREMENTS.every((m) => Number.isFinite(m.ratio))).toBe(true);
    expect(MEASUREMENTS.length).toBeGreaterThan(600);
  });

  it('paints a node without a ground of its own with what is behind it, not with the body background', () => {
    // a toast glyph sits on the toast surface (an element named `body` in the stylesheet must not match a <span>)
    const glyph = SCENARIOS.find((s) => s.name === 'Toast success glyph') as Scenario;
    expect(hexOf(measure(glyph, 'dark', 'bg-canvas', 'base').bg)).toBe('#18211f');
    expect(hexOf(measure(glyph, 'light', 'bg-canvas', 'base').bg)).toBe('#dce8e6');
    // the same node with no ground of its own anywhere above takes the page ground it is given
    const bare: Scenario = { name: 'bare', chain: [{ classes: ['no-such-class'] }], measure: 'text' };
    expect(hexOf(measure(bare, 'dark', 'bg-surface-hover', 'base').bg)).toBe('#232f2d');
    expect(hexOf(measure(bare, 'light', 'bg-surface', 'base').bg)).toBe('#dce8e6');
  });

  it('applies hover to every ancestor and focus only to the focused element', () => {
    // the check mark of a focused menu item sits on the item focus ground (surface-hover), not on the menu surface
    const check = SCENARIOS.find((s) => s.name === 'MenuCheckboxItem check mark') as Scenario;
    expect(hexOf(measure(check, 'dark', 'bg-canvas', 'focus').bg)).toBe('#232f2d');
    expect(hexOf(measure(check, 'light', 'bg-canvas', 'focus').bg)).toBe('#cddbd8');
    expect(hexOf(measure(check, 'light', 'bg-canvas', 'hover').bg)).toBe('#cddbd8');
    expect(hexOf(measure(check, 'light', 'bg-canvas', 'base').bg)).toBe('#dce8e6');
    // focus on the item does not turn the (unfocused) menu container into a :focus-visible node
    const menuOnly: Scenario = { name: 'menu', chain: [{ classes: ['ae-menu'] }, { classes: ['ae-menu__item'] }], measure: 'text', focusAt: 0 };
    expect(hexOf(measure(menuOnly, 'dark', 'bg-canvas', 'focus').bg)).toBe('#18211f');
  });

  it('keeps the error stripe Terracotta in both themes, and warning visibly different from info', () => {
    for (const theme of ['dark', 'light'] as const) {
      const tokens = theme === 'dark' ? darkTokens : lightTokens;
      const root: NodeSpec = { tag: 'html', attrs: theme === 'light' ? { 'data-theme': 'light' } : {}, state: 'base' };
      const stripe = (kind: string) => resolve([root, toast(kind)], 'stripe', theme);
      expect(hexOf(stripe('error') as Rgba), theme).toBe((tokens.get('--accent-danger') ?? '').toLowerCase());
      expect(stripe('warning'), theme).not.toEqual(stripe('info'));
    }
    const widths = (kind: string) => RULES.filter((rule) => rule.selectors.includes(`.ae-toast--${kind}`)).map((rule) => rule.decls.get('border-inline-start-width'));
    expect(widths('warning')).toContain('5px'); // a thicker stripe, not a new colour (Ocra stays reserved for the relay)
    expect(widths('info')).not.toContain('5px');
  });

  it.each(MEASUREMENTS.map((m) => [`${m.scenario} | ${m.theme} on ${m.surface} | ${m.state}`, m] as const))('%s', (_label, m) => {
    expect(m.ratio, `${hexOf(m.fg)} on ${hexOf(m.bg)}`).toBeGreaterThanOrEqual(m.min);
  });

  it('writes the table of ratios to the file named by AEDES_CONTRAST_REPORT, when set', () => {
    const target = process.env['AEDES_CONTRAST_REPORT'];
    if (target === undefined || target === '') return;
    const lines = MEASUREMENTS.map((m) => `${m.scenario.padEnd(44)} ${m.theme.padEnd(5)} ${m.surface.padEnd(10)} ${m.state.padEnd(5)} ${hexOf(m.fg)} on ${hexOf(m.bg)}  ${m.ratio.toFixed(2)}  (min ${m.min})`);
    writeFileSync(target, `${lines.join('\n')}\n`);
  });
});

// @ts-check
/**
 * Custom ESLint rule `aedes/no-raw-design-values`.
 *
 * Brand rule (Context/Brand.md, CLAUDE.md): colours and radii come from the CSS variables of `public/tokens.css`.
 * The rule looks at STYLE POSITIONS only, never at free text:
 *   - CSS declarations (`src/**\/*.css`, `public/**\/*.css` except tokens.css);
 *   - TSX: the `style` attribute, style-like properties of object literals (`color`, `borderRadius`, ...),
 *     SVG paint attributes (`fill`, `stroke`, `stopColor`, ...), `el.style.x = ...`, `style.setProperty(name, value)`,
 *     canvas `fillStyle` / `strokeStyle` / `shadowColor` assignments.
 * Colours are data in other places (whiteboard palettes, protocol fields), so strings such as '#000000',
 * '#add' (a selector) or 'see issue #123' are never reported, and neither are keys such as `radius` or `blurRadius`.
 *
 * Reported:
 *   - hex colours;
 *   - colour functions (rgb, hsl, oklch, color-mix, ...) unless their arguments are token references;
 *   - CSS named colours (red, white, ...) in colour-bearing properties, including logical borders and custom properties;
 *   - radius values that are not `0` or purely `var(--radius-*)` (`border*-radius`, `borderRadius`, `--radius-*`).
 * Scope (eslint.config.js): CSS files and src/{features,ui,app}/**\/*.tsx, tests excluded.
 */

const HEX = /(^|[\s:,(])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?=$|[\s;,)])/;
const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix|color|device-cmyk)\(/gi;

const NAMED_COLORS = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
    'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray ' +
    'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue ' +
    'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
    'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
    'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue ' +
    'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred ' +
    'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
    'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
    'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
    'whitesmoke yellow yellowgreen'
  ).split(' '),
);

/** Colour-bearing CSS properties (kebab-case). Custom properties (`--*`) are always colour-bearing. */
const COLOR_PROPERTY =
  /^(?:--.*|color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|column-rule(?:-color)?|text-decoration(?:-color)?|text-emphasis(?:-color)?|-webkit-text-(?:fill|stroke)-color|fill|stroke|stop-color|flood-color|lighting-color|caret-color|accent-color|scrollbar-color|box-shadow|text-shadow)$/;

/** Real radius properties: `border-radius`, the four corners, the logical corners, and `--radius*` custom properties. */
const RADIUS_PROPERTY = /^(?:(?:-webkit-)?border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius|--radius.*)$/;

/** Canvas 2D / DOM style assignment targets that carry a colour. */
const COLOR_ASSIGN_TARGETS = new Set(['fillStyle', 'strokeStyle', 'shadowColor']);

const CSS_WIDE_KEYWORDS = new Set(['transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none']);
const NEUTRAL_RADIUS = /^(?:0|0px|inherit|initial|unset|revert|revert-layer)$/i;

/** @param {string} name */
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).toLowerCase();

/** Drop quoted strings and url(...) payloads: they are not colour values. @param {string} text */
function stripOpaque(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/url\([^)]*\)/gi, 'url()');
}

/** Content between the parenthesis that opens at `open`; handles nesting. @param {string} text @param {number} open */
function balancedArgs(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

/** Remove every `<fn>(...)` group (balanced) whose name matches `fnPattern`. @param {string} text @param {RegExp} fnPattern global regex ending in `\(` */
function removeCalls(text, fnPattern) {
  let out = text;
  for (let guard = 0; guard < 50; guard += 1) {
    fnPattern.lastIndex = 0;
    const match = fnPattern.exec(out);
    if (match === null) break;
    const open = match.index + match[0].length - 1;
    const inner = balancedArgs(out, open);
    out = out.slice(0, match.index) + out.slice(open + inner.length + 2);
  }
  return out;
}

const VAR_CALL = /var\(/gi;

/**
 * A colour function is acceptable only when its colour comes from tokens: `rgb(var(--accent-rgb) / 50%)`,
 * `color-mix(in srgb, var(--a) 40%, transparent)`. `rgba(255, 0, 0, var(--a))` is raw (channels are literals).
 * @param {string} fn lower-cased function name @param {string} args
 */
function colorFunctionUsesTokens(fn, args) {
  const trimmed = args.trim().replace(/^from\s+/i, '');
  if (fn === 'color-mix') {
    const rest = removeCalls(args, VAR_CALL);
    return args.includes('var(') && findRawColor(rest) === null && findNamedColor(rest) === null;
  }
  return trimmed.startsWith('var(');
}

/** @param {string} text raw colour finding in a style value (hex, function) or null */
function findRawColor(text) {
  const clean = stripOpaque(text);
  const hex = HEX.exec(clean);
  if (hex) return hex[0].trim().replace(/^[:,(]/, '').trim();
  for (const match of clean.matchAll(COLOR_FN)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const fn = match[0].slice(0, -1).toLowerCase();
    if (!colorFunctionUsesTokens(fn, balancedArgs(clean, open))) return match[0];
  }
  return null;
}

/** First named colour used as a bare keyword, ignoring var() payloads and CSS-wide keywords. @param {string} value */
function findNamedColor(value) {
  const text = removeCalls(stripOpaque(value), VAR_CALL);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    if (NAMED_COLORS.has(word) && !CSS_WIDE_KEYWORDS.has(word)) return word;
  }
  return null;
}

/**
 * Acceptable radius: `0`-like keywords and `var(--radius-*)` references only. `var(--radius-md) 4px` is raw;
 * math functions that contain a token (`calc(var(--radius-md) - 2px)`) are tolerated.
 * @param {string} value
 */
function isTokenRadius(value) {
  const v = value.trim().replace(/\s*!important$/i, '');
  if (v === '') return true;
  // math groups that reference a token are fine; strip them, then var() references, then require neutral leftovers
  let rest = v;
  for (let guard = 0; guard < 50; guard += 1) {
    const m = /\b(?:calc|min|max|clamp)\(/i.exec(rest);
    if (m === null) break;
    const open = m.index + m[0].length - 1;
    const inner = balancedArgs(rest, open);
    if (!inner.includes('var(')) return false;
    rest = rest.slice(0, m.index) + rest.slice(open + inner.length + 2);
  }
  rest = removeCalls(rest, VAR_CALL);
  return rest
    .split(/[\s/]+/)
    .filter((part) => part !== '')
    .every((part) => NEUTRAL_RADIUS.test(part));
}

/**
 * @param {string} property CSS property or camelCase style key
 * @param {string} value stringified static value
 * @returns {{ messageId: 'rawColor' | 'rawRadius', data: { value: string } } | null}
 */
function checkDeclaration(property, value) {
  const prop = property.startsWith('--') ? property : kebab(property);
  if (RADIUS_PROPERTY.test(prop)) {
    return isTokenRadius(value) ? null : { messageId: 'rawRadius', data: { value: value.trim() } };
  }
  const raw = findRawColor(value);
  if (raw !== null) return { messageId: 'rawColor', data: { value: raw } };
  if (COLOR_PROPERTY.test(prop)) {
    const named = findNamedColor(value);
    if (named !== null) return { messageId: 'rawColor', data: { value: named } };
  }
  return null;
}

/**
 * Static text of a string literal or template literal (expressions count as token references).
 * @param {any} node @returns {string | null}
 */
function staticText(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    return node.quasis.map((/** @type {any} */ q) => q.value.cooked ?? q.value.raw).join('var(--dynamic)');
  }
  return null;
}

/** @param {any} node @returns {string | null} static key name of a Property */
function keyName(node) {
  const key = node.key;
  if (node.computed) return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

/** @param {any} node @returns {boolean} true when `node` sits inside a JSX `style={...}` attribute */
function insideStyleAttribute(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === 'JSXAttribute') return cur.name.type === 'JSXIdentifier' && cur.name.name === 'style';
  }
  return false;
}

/** @param {string} kebabName */
const isStyleProperty = (kebabName) => RADIUS_PROPERTY.test(kebabName) || COLOR_PROPERTY.test(kebabName);

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow raw colours and radii in style positions; use var(--token) from tokens.css.' },
    schema: [],
    messages: {
      rawColor: 'Raw colour "{{value}}" is not allowed: use a CSS variable from tokens.css (var(--...)).',
      rawRadius: 'Raw radius "{{value}}" is not allowed: use var(--radius-sm|md|lg|pill) from tokens.css.',
    },
  },
  create(context) {
    /** @param {any} node @param {{ messageId: 'rawColor' | 'rawRadius', data: { value: string } } | null} found */
    const report = (node, found) => {
      if (found !== null) context.report({ node, messageId: found.messageId, data: found.data });
    };

    return /** @type {any} */ ({
      // ---- TSX ----
      /** @param {any} node  `{ color: '#fff' }`, `style={{ anything: ... }}`, `{ borderRadius: 4 }` */
      Property(node) {
        if (node.parent.type !== 'ObjectExpression') return;
        const name = keyName(node);
        if (name === null) return;
        const prop = name.startsWith('--') ? name : kebab(name);
        const inStyle = insideStyleAttribute(node);
        if (!inStyle && !isStyleProperty(prop)) return;
        const v = node.value;
        if (v.type === 'Literal' && typeof v.value === 'number') {
          if (RADIUS_PROPERTY.test(prop) && v.value !== 0) report(v, { messageId: 'rawRadius', data: { value: String(v.value) } });
          return;
        }
        const text = staticText(v);
        if (text !== null) report(v, checkDeclaration(name, text));
      },
      /** @param {any} node  `<path fill="red" stroke="#0f0" />` */
      JSXAttribute(node) {
        if (node.name.type !== 'JSXIdentifier' || node.value?.type !== 'Literal' || typeof node.value.value !== 'string') return;
        const prop = kebab(node.name.name);
        if (!COLOR_PROPERTY.test(prop) || prop.startsWith('--')) return;
        report(node.value, checkDeclaration(prop, node.value.value));
      },
      /** @param {any} node  `el.style.color = 'red'`, `ctx.fillStyle = '#fff'` */
      AssignmentExpression(node) {
        const left = node.left;
        if (left.type !== 'MemberExpression' || left.computed || left.property.type !== 'Identifier') return;
        const text = staticText(node.right);
        if (text === null) return;
        const target = left.property.name;
        const viaStyle = left.object.type === 'MemberExpression' && !left.object.computed && left.object.property.type === 'Identifier' && left.object.property.name === 'style';
        if (viaStyle) report(node.right, checkDeclaration(target, text));
        else if (COLOR_ASSIGN_TARGETS.has(target)) report(node.right, checkDeclaration('color', text));
      },
      /** @param {any} node  `el.style.setProperty('--x', '#f00')` */
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier' || callee.property.name !== 'setProperty') return;
        const [nameArg, valueArg] = node.arguments;
        if (!nameArg || !valueArg) return;
        const name = staticText(nameArg);
        const value = staticText(valueArg);
        if (name !== null && value !== null) report(valueArg, checkDeclaration(name, value));
      },
      // ---- CSS (@eslint/css language) ----
      /** @param {any} node */
      Declaration(node) {
        const text = context.sourceCode.getText(node.value);
        report(node, checkDeclaration(String(node.property), text));
      },
    });
  },
};

export default rule;

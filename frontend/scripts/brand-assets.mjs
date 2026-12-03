// @ts-check
/**
 * Aedes visual identity: the symbol, its variants and the web icon set, as pure functions that return SVG / JSON text.
 * Nothing here touches the disk or a browser: `gen-brand-assets.mjs` writes the files and rasterises the PNGs, and
 * `tools/brandAssets.test.ts` checks that the committed files are exactly what these functions return.
 *
 * The master is the drawing of the identity (mine-light / mine-dark, 128 grid): a Vermilion roof, a gable "A" with its
 * counter-form that touches the ridge, two pillars, and a Vermilion (or teal) vertical axis and crossbar with peer nodes
 * and a white central node. The variants only change colours (light, dark / tile), keep the contours (outline, mono)
 * or simplify (micro: roof, A and pillars, thicker, no lines or nodes).
 */

/** Brand palette (Context/Brand.md section 1). */
export const PALETTE = Object.freeze({
  teal: '#004B44', // Deep Forest Teal
  vermilion: '#F04E23', // Vibrant Vermilion
  charcoal: '#1E2022', // Carbon Charcoal
  sage: '#DCE8E6', // Soft Sage Mist
  white: '#FFFFFF', // Pure White
});

const r2 = (/** @type {number} */ n) => +n.toFixed(2);

/** The geometry of the full symbol, shared with src/ui/BrandMark.tsx (a test keeps them equal). */
export const GEOM = Object.freeze({
  roof: 'M10 54L64 14L118 54', // stroke, width 11, mitred
  roofWidth: 11,
  pillarL: { x: 20, y: 58, width: 11, height: 56, rx: 1.5 },
  pillarR: { x: 97, y: 58, width: 11, height: 56, rx: 1.5 },
  /** The A (apex 4 units under the underside of the roof ridge) with its counter-form, even-odd. */
  a: 'M64 24L94 114H77L71 96H57L51 114H34ZM64 58L68.5 82H59.5Z',
  /** Vertical axis and crossbar, stroke 3.2 with round caps. */
  lines: 'M64 32V100M42 82H86',
  linesWidth: 3.2,
  nodes: [
    { cx: 64, cy: 46, r: 3.6 },
    { cx: 42, cy: 82, r: 4.2 },
    { cx: 86, cy: 82, r: 4.2 },
  ],
  centre: { cx: 64, cy: 82, r: 5.2, strokeWidth: 2.4 },
});

/** Ink of the full symbol on its 128 grid (the mitred roof ends included): used to centre it on tiles. */
export const SYMBOL_BOX = Object.freeze({ x: 6.5, y: 7, width: 115, height: 107.5 });

/**
 * @typedef {object} Colors
 * @property {string} roof @property {string} pillarL @property {string} pillarR @property {string} a
 * @property {string} lines axis, crossbar and the outer nodes @property {string} centre the central node: white fill, this stroke
 */
/** @type {Readonly<Record<'light' | 'dark' | 'tile', Colors>>} */
export const SCHEMES = Object.freeze({
  /** For light grounds: Vermilion roof, teal A and left pillar, charcoal right pillar, Vermilion lines. */
  light: { roof: PALETTE.vermilion, pillarL: PALETTE.teal, pillarR: PALETTE.charcoal, a: PALETTE.teal, lines: PALETTE.vermilion, centre: PALETTE.vermilion },
  /** For teal and dark grounds: light A and pillars, teal lines. */
  dark: { roof: PALETTE.vermilion, pillarL: PALETTE.sage, pillarR: PALETTE.sage, a: PALETTE.white, lines: PALETTE.teal, centre: PALETTE.teal },
  /** On a Deep Forest Teal tile: the dark colours. */
  tile: { roof: PALETTE.vermilion, pillarL: PALETTE.sage, pillarR: PALETTE.sage, a: PALETTE.white, lines: PALETTE.teal, centre: PALETTE.teal },
});

/** @param {string} body @param {string} viewBox @param {string} title @param {string} [extra] */
const svg = (body, viewBox, title, extra = '') => {
  const [, , w, h] = viewBox.split(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${w}" height="${h}" fill="none" role="img"${extra}>\n  <title>${title}</title>\n${body}</svg>\n`;
};
const lines = (/** @type {string[]} */ l, /** @type {string} */ indent) => l.map((x) => indent + x + '\n').join('');
const rect = (/** @type {{ x: number, y: number, width: number, height: number, rx: number }} */ p, /** @type {string} */ attrs) =>
  `<rect x="${p.x}" y="${p.y}" width="${p.width}" height="${p.height}" rx="${p.rx}" ${attrs}/>`;

/** The full symbol. @param {Colors} c @param {{ indent?: string }} [o] */
export function symbolBody(c, { indent = '  ' } = {}) {
  return lines(
    [
      `<path d="${GEOM.roof}" stroke="${c.roof}" stroke-width="${GEOM.roofWidth}" stroke-linejoin="miter" stroke-miterlimit="10"/>`,
      rect(GEOM.pillarL, `fill="${c.pillarL}"`),
      rect(GEOM.pillarR, `fill="${c.pillarR}"`),
      `<path fill-rule="evenodd" fill="${c.a}" d="${GEOM.a}"/>`,
      `<path d="${GEOM.lines}" stroke="${c.lines}" stroke-width="${GEOM.linesWidth}" stroke-linecap="round"/>`,
      ...GEOM.nodes.map((k) => `<circle cx="${k.cx}" cy="${k.cy}" r="${k.r}" fill="${c.lines}"/>`),
      `<circle cx="${GEOM.centre.cx}" cy="${GEOM.centre.cy}" r="${GEOM.centre.r}" fill="${PALETTE.white}" stroke="${c.centre}" stroke-width="${GEOM.centre.strokeWidth}"/>`,
    ],
    indent,
  );
}

/** The roof as a closed polygon (the outline of its stroke): the contour variants need a shape, not a stroke. */
function roofPolygon() {
  const [x0, y0, x1, y1] = [10, 54, 64, 14];
  const len = Math.hypot(x1 - x0, y1 - y0);
  const [nx, ny] = [(y1 - y0) / len * -1, (x1 - x0) / len]; // unit normal pointing down-right
  const h = GEOM.roofWidth / 2;
  const ridge = h / ny; // vertical distance from the centre line to its offsets
  const p = [
    [x0 - h * nx, y0 - h * ny],
    [64, y1 - ridge],
    [128 - x0 + h * nx, y0 - h * ny],
    [128 - x0 - h * nx, y0 + h * ny],
    [64, y1 + ridge],
    [x0 + h * nx, y0 + h * ny],
  ];
  return `M${p.map(([x, y]) => `${r2(x ?? 0)} ${r2(y ?? 0)}`).join('L')}Z`;
}

/** Outline, the "Icon / Favicon" of the sheet: contours only, in currentColor. */
function outlineBody(indent = '  ') {
  const s = 'stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"';
  return lines(
    [
      `<path d="${roofPolygon()}" ${s}/>`,
      rect(GEOM.pillarL, s),
      rect(GEOM.pillarR, s),
      `<path fill-rule="evenodd" d="${GEOM.a}" ${s}/>`,
      `<path d="${GEOM.lines}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
      ...GEOM.nodes.map((k) => `<circle cx="${k.cx}" cy="${k.cy}" r="${k.r}" ${s}/>`),
      `<circle cx="${GEOM.centre.cx}" cy="${GEOM.centre.cy}" r="${GEOM.centre.r}" ${s}/>`,
    ],
    indent,
  );
}

/** Monochrome solid in currentColor: roof, pillars and the A; the axis and the crossbar are slits cut out of the A (even-odd). */
function monoBody(indent = '  ') {
  const slits = 'M62.4 32H65.6V94H62.4ZM47 80.4H81V83.6H47Z';
  return lines(
    [
      `<path d="${roofPolygon()}" fill="currentColor"/>`,
      rect(GEOM.pillarL, 'fill="currentColor"'),
      rect(GEOM.pillarR, 'fill="currentColor"'),
      `<path fill-rule="evenodd" d="${GEOM.a}${slits}" fill="currentColor"/>`,
    ],
    indent,
  );
}

// ---- micro symbol (24 px and below) -----------------------------------------------------------------------------------------
/** Roof, A and pillars only, every stroke thicker (roof 16 against 11, pillars 15 against 11, feet 22 against 17). */
export const MICRO = Object.freeze({
  roof: 'M8 56L64 16L120 56',
  roofWidth: 16,
  pillarL: { x: 14, y: 64, width: 15, height: 50, rx: 1.5 },
  pillarR: { x: 99, y: 64, width: 15, height: 50, rx: 1.5 },
  a: 'M64 28L97 114H75L70 98H58L53 114H31ZM64 62L70.5 86H57.5Z',
});
export const MICRO_BOX = Object.freeze({ x: 6, y: 8, width: 116, height: 106 });
/** @param {Pick<Colors, 'roof' | 'pillarL' | 'pillarR' | 'a'>} c @param {{ indent?: string }} [o] */
export function microBody(c, { indent = '  ' } = {}) {
  return lines(
    [
      `<path d="${MICRO.roof}" stroke="${c.roof}" stroke-width="${MICRO.roofWidth}" stroke-linejoin="miter" stroke-miterlimit="10"/>`,
      rect(MICRO.pillarL, `fill="${c.pillarL}"`),
      rect(MICRO.pillarR, `fill="${c.pillarR}"`),
      `<path fill-rule="evenodd" fill="${c.a}" d="${MICRO.a}"/>`,
    ],
    indent,
  );
}

const BOX = '0 0 128 128';

/**
 * A tile in Deep Forest Teal with the symbol centred on it.
 * @param {number} size @param {number} radius @param {number} scale symbol scale
 * @param {(indent: string) => string} body @param {{ x: number, y: number, width: number, height: number }} box
 */
function tile(size, radius, scale, body, box) {
  const tx = +(size / 2 - (box.x + box.width / 2) * scale).toFixed(3);
  const ty = +(size / 2 - (box.y + box.height / 2) * scale).toFixed(3);
  const rectEl = `  <rect width="${size}" height="${size}"${radius > 0 ? ` rx="${radius}"` : ''} fill="${PALETTE.teal}"/>\n`;
  return `${rectEl}  <g transform="translate(${tx} ${ty}) scale(${scale})">\n${body('    ')}  </g>\n`;
}

/**
 * Wordmark and signature of the lockup. The fonts are the brand's; the stacks keep it legible where they are missing.
 * @param {'dark' | 'light'} scheme
 */
function lockup(scheme) {
  const dark = scheme === 'dark';
  const ink = dark ? PALETTE.sage : PALETTE.charcoal;
  const sign = dark ? '#7FC9BE' : PALETTE.teal;
  const s = 0.8;
  const tx = r2(4 - SYMBOL_BOX.x * s);
  const ty = r2(50 - (SYMBOL_BOX.y + SYMBOL_BOX.height / 2) * s);
  return svg(
    `  <g transform="translate(${tx} ${ty}) scale(${s})">\n${symbolBody(SCHEMES[scheme], { indent: '    ' })}  </g>\n` +
      `  <text x="112" y="62" fill="${ink}" font-family="'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" font-size="46" font-weight="600" letter-spacing="-0.03em">Aedes</text>\n` +
      `  <text x="114" y="87" fill="${sign}" font-family="'Cormorant Garamond', Georgia, serif" font-size="14" font-weight="600" letter-spacing="0.26em">AEDES EMMANUELIS</text>\n`,
    '0 0 380 100',
    'Aedes Emmanuelis',
  );
}

/** Every SVG source of the identity, by path relative to public/. */
export function buildSvgs() {
  /** @type {Record<string, string>} */
  const out = {};
  out['images/brand/aedes-symbol.svg'] = svg(symbolBody(SCHEMES.light), BOX, 'Aedes');
  out['images/brand/aedes-symbol-dark.svg'] = svg(symbolBody(SCHEMES.dark), BOX, 'Aedes');
  out['images/brand/aedes-symbol-tile.svg'] = svg(tile(128, 28, 0.95, (i) => symbolBody(SCHEMES.tile, { indent: i }), SYMBOL_BOX), BOX, 'Aedes');
  out['images/brand/aedes-symbol-outline.svg'] = svg(outlineBody(), BOX, 'Aedes', ' color="' + PALETTE.teal + '"');
  out['images/brand/aedes-symbol-mono.svg'] = svg(monoBody(), BOX, 'Aedes', ' color="' + PALETTE.charcoal + '"');
  out['images/brand/aedes-micro.svg'] = svg(microBody(SCHEMES.light), BOX, 'Aedes');
  out['images/brand/aedes-lockup-dark.svg'] = lockup('dark');
  out['images/brand/aedes-lockup-light.svg'] = lockup('light');
  // Safari pinned tab: a single shape on a transparent ground
  out['images/brand/mask-icon.svg'] = svg(monoBody().replaceAll('currentColor', '#000000'), BOX, 'Aedes');
  // Tab icon: Deep Forest Teal tile that reads on light and dark browser chrome, micro symbol (24 px and below)
  out['favicon.svg'] = svg(tile(32, 7, 0.25, (i) => microBody(SCHEMES.tile, { indent: i }), MICRO_BOX), '0 0 32 32', 'Aedes');
  return out;
}

/** Colours of the PWA manifest (the tokens of the dark theme: Deep Forest Teal on the tile, the dark canvas behind). */
export const MANIFEST_COLORS = Object.freeze({ theme: PALETTE.teal, background: '#0E1615' });

export function buildManifest() {
  return (
    JSON.stringify(
      {
        name: 'Aedes',
        short_name: 'Aedes',
        description: 'Ephemeral peer-to-peer WebRTC rooms.',
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: MANIFEST_COLORS.theme,
        background_color: MANIFEST_COLORS.background,
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      null,
      2,
    ) + '\n'
  );
}

/**
 * Raster targets: file (relative to public/), pixel size, and which SVG source to draw.
 *  - `favicon` / `tile-detail`: the rounded teal tile, with the micro symbol (24 px and below) or the full one;
 *  - `full-bleed`: opaque square, symbol inside the maskable safe zone (apple-touch-icon, maskable).
 * @typedef {{ file: string, size: number, kind: 'favicon' | 'tile-detail' | 'full-bleed', symbolScale?: number }} RasterTarget
 * @type {readonly RasterTarget[]}
 */
export const RASTER_TARGETS = Object.freeze([
  { file: 'favicon-16.png', size: 16, kind: 'favicon' },
  { file: 'favicon-32.png', size: 32, kind: 'favicon' },
  { file: 'favicon-48.png', size: 48, kind: 'tile-detail' },
  { file: 'apple-touch-icon.png', size: 180, kind: 'full-bleed', symbolScale: 0.72 },
  { file: 'icon-192.png', size: 192, kind: 'tile-detail' },
  { file: 'icon-512.png', size: 512, kind: 'tile-detail' },
  // maskable: the whole symbol inside the central circle of 80% (the safe zone of the W3C spec)
  { file: 'icon-maskable-512.png', size: 512, kind: 'full-bleed', symbolScale: 0.56 },
]);

/** Sizes packed in favicon.ico (PNG-compressed entries). */
export const ICO_SIZES = Object.freeze([16, 32, 48]);

/** SVG for one raster target: always a square canvas of `size` user units. */
export function rasterSvg(/** @type {RasterTarget} */ t) {
  if (t.kind === 'favicon') {
    return buildSvgs()['favicon.svg'] ?? '';
  }
  const scale = +((t.size * (t.symbolScale ?? 0.66)) / SYMBOL_BOX.width).toFixed(4);
  const radius = t.kind === 'full-bleed' ? 0 : Math.round(t.size * 0.22);
  return svg(tile(t.size, radius, scale, (i) => symbolBody(SCHEMES.tile, { indent: i }), SYMBOL_BOX), `0 0 ${t.size} ${t.size}`, 'Aedes');
}

/** Open Graph card, 1200 x 630: the identity sheet's dark ground, the lockup and the current Aedes description. HTML rendered by the browser, so the fonts are the real ones. */
export const OG_SIZE = Object.freeze({ width: 1200, height: 630 });
export function ogHtml(/** @type {{ fontsCssHref: string }} */ { fontsCssHref }) {
  const symbol = svg(symbolBody(SCHEMES.dark), BOX, 'Aedes').replace('width="128" height="128"', 'width="236" height="236"');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="${fontsCssHref}">
<style>
  html,body{margin:0;width:1200px;height:630px;overflow:hidden}
  body{position:relative;background:#0E1615;color:${PALETTE.sage};font-family:'Inter',sans-serif}
  .wash{position:absolute;inset:0;background:
    radial-gradient(130% 100% at 100% 100%, ${PALETTE.teal} 0%, rgba(0,75,68,0) 70%),
    linear-gradient(135deg, rgba(0,75,68,0.0) 55%, rgba(240,78,35,0.10) 100%)}
  .band{position:absolute;inset-inline-end:-120px;inset-block-start:-80px;width:520px;height:900px;transform:rotate(24deg);
    border-radius:260px;background:rgba(220,232,230,0.07);border:1.5px solid rgba(220,232,230,0.16)}
  .band.v{inset-inline-end:40px;width:150px;background:rgba(240,78,35,0.30);border-color:rgba(240,78,35,0.50)}
  .row{position:absolute;inset-inline-start:96px;inset-block-start:174px;display:flex;align-items:center;gap:56px}
  .sym{width:236px;height:236px;flex:none}
  .name{font-weight:600;font-size:132px;letter-spacing:-0.035em;line-height:1;color:#FFFFFF}
  .sign{margin-block-start:18px;font-family:'Cormorant Garamond',Georgia,serif;font-weight:600;font-size:26px;letter-spacing:0.28em;color:#7FC9BE}
  .desc{position:absolute;inset-inline-start:96px;inset-block-start:452px;font-size:34px;font-weight:400;color:${PALETTE.sage};letter-spacing:-0.005em}
  .rule{position:absolute;inset-inline-start:96px;inset-block-start:430px;width:72px;height:4px;border-radius:2px;background:${PALETTE.vermilion}}
</style></head>
<body><div class="wash"></div><div class="band"></div><div class="band v"></div>
<div class="row"><div class="sym">${symbol}</div><div><div class="name">Aedes</div><div class="sign">AEDES EMMANUELIS</div></div></div>
<div class="rule"></div><div class="desc">Ephemeral peer-to-peer WebRTC rooms.</div>
</body></html>`;
}

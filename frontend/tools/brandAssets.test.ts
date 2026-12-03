// @vitest-environment node
/**
 * The Aedes visual identity (Context/Brand.md): the SVG sources are what scripts/brand-assets.mjs generates, the rasters
 * (committed, produced by scripts/gen-brand-assets.mjs) exist at their sizes, favicon.ico packs 16/32/48, the manifest and index.html
 * point at files that exist, and the colours are the brand palette and tokens.css. Regenerate with:
 *   node scripts/gen-brand-assets.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildManifest, buildSvgs, GEOM, ICO_SIZES, MANIFEST_COLORS, MICRO, MICRO_BOX, OG_SIZE, PALETTE, RASTER_TARGETS, rasterSvg, SYMBOL_BOX } from '../scripts/brand-assets.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (rel: string) => readFileSync(path.join(PUBLIC, rel), 'utf8');
const bytes = (rel: string) => readFileSync(path.join(PUBLIC, rel));

function pngInfo(buf: Buffer): { width: number; height: number; colorType: number } {
  expect(buf.subarray(0, 8).toString('hex'), 'PNG signature').toBe('89504e470d0a1a0a');
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] ?? -1 };
}

const SVGS = buildSvgs();
const tokens = (() => {
  const css = read('tokens.css');
  const block = (selector: string) => css.slice(css.indexOf('{', css.indexOf(`${selector} {`)) + 1, css.indexOf('\n}', css.indexOf(`${selector} {`)));
  const decl = (b: string) => new Map([...b.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1] ?? '', (m[2] ?? '').trim()]));
  const dark = decl(block(':root'));
  return { dark, light: new Map([...dark, ...decl(block('[data-theme="light"]'))]) };
})();

describe('SVG sources', () => {
  it('covers the variants of Brand.md: master, dark, tile, outline, mono, micro, two lockups, mask-icon, favicon', () => {
    expect(Object.keys(SVGS).sort()).toEqual(
      [
        'favicon.svg',
        'images/brand/aedes-lockup-dark.svg',
        'images/brand/aedes-lockup-light.svg',
        'images/brand/aedes-micro.svg',
        'images/brand/aedes-symbol-dark.svg',
        'images/brand/aedes-symbol-mono.svg',
        'images/brand/aedes-symbol-outline.svg',
        'images/brand/aedes-symbol-tile.svg',
        'images/brand/aedes-symbol.svg',
        'images/brand/mask-icon.svg',
      ].sort(),
    );
  });

  it.each(Object.entries(SVGS))('%s is committed exactly as generated, and is a safe, self-contained SVG', (name, content) => {
    expect(read(name), `${name} differs from the generator: run node scripts/gen-brand-assets.mjs`).toBe(content);
    expect(content).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
    expect(content).toContain('<title>');
    expect(content).not.toMatch(/<script|<image|<foreignObject|<style|href=|url\(|on\w+=/i);
    expect(content.replace('http://www.w3.org/2000/svg', '')).not.toMatch(/https?:\/\//);
  });

  it('colours are the brand palette (plus currentColor / black for the monochrome files)', () => {
    const allowed = new Set([...Object.values(PALETTE), '#7FC9BE'].map((c) => c.toUpperCase())); // #7FC9BE: the signature on the dark lockup
    for (const [name, content] of Object.entries(SVGS)) {
      for (const hex of content.match(/#[0-9A-Fa-f]{6}\b/g) ?? []) {
        const ok = allowed.has(hex.toUpperCase()) || (name.endsWith('mask-icon.svg') && hex === '#000000');
        expect(ok, `${name}: ${hex}`).toBe(true);
      }
    }
    for (const mono of ['images/brand/aedes-symbol-mono.svg', 'images/brand/aedes-symbol-outline.svg']) expect(SVGS[mono]).toContain('currentColor');
    expect(SVGS['images/brand/mask-icon.svg']).not.toContain('currentColor');
  });

  it('the master is the drawing of the identity: Vermilion roof, teal A and left pillar, charcoal right pillar, Vermilion lines, white central node', () => {
    const master = SVGS['images/brand/aedes-symbol.svg'] ?? '';
    expect(master).toContain(`d="${GEOM.roof}" stroke="${PALETTE.vermilion}"`);
    expect(master).toContain(`fill="${PALETTE.teal}" d="${GEOM.a}"`);
    expect(master).toContain(`fill="${PALETTE.charcoal}"`);
    expect(master).toContain(`fill="${PALETTE.white}" stroke="${PALETTE.vermilion}"`);
    expect(PALETTE).toEqual({ teal: '#004B44', vermilion: '#F04E23', charcoal: '#1E2022', sage: '#DCE8E6', white: '#FFFFFF' });
    // the apex of the A grazes the ridge of the roof: it sits a few units under the underside of the roof, never overlapping it
    const apexY = Number(/^M64 (\d+)/.exec(GEOM.a)?.[1]);
    const ridgeUnderside = 14 + GEOM.roofWidth / 2 / (54 / Math.hypot(54, 40));
    expect(apexY - ridgeUnderside).toBeGreaterThan(0);
    expect(apexY - ridgeUnderside).toBeLessThanOrEqual(4);
    expect(GEOM.nodes).toHaveLength(3);
  });

  it('the dark variant (and the tile) is the dark drawing: light A and pillars, teal lines', () => {
    const dark = SVGS['images/brand/aedes-symbol-dark.svg'] ?? '';
    expect(dark).toContain(`fill="${PALETTE.white}" d="${GEOM.a}"`);
    expect(dark).toContain(`fill="${PALETTE.sage}"`);
    expect(dark).toContain(`stroke="${PALETTE.teal}" stroke-width="${GEOM.linesWidth}"`);
    const tileSvg = SVGS['images/brand/aedes-symbol-tile.svg'] ?? '';
    expect(tileSvg).toContain(`<rect width="128" height="128" rx="28" fill="${PALETTE.teal}"/>`);
    expect(tileSvg).toContain(`fill="${PALETTE.white}" d="${GEOM.a}"`);
  });

  it('the micro symbol (24 px and below) is roof, A and pillars only, and thicker than the master', () => {
    const micro = SVGS['images/brand/aedes-micro.svg'] ?? '';
    expect(micro).not.toMatch(/<circle|stroke-linecap/); // no axis, crossbar or nodes
    expect(micro.match(/<rect/g)?.length).toBe(2); // the pillars
    expect(micro).toContain(`d="${MICRO.a}"`);
    const rel = (v: number, box: { height: number }) => v / box.height;
    expect(rel(MICRO.roofWidth, MICRO_BOX)).toBeGreaterThanOrEqual(rel(GEOM.roofWidth, SYMBOL_BOX) * 1.3);
    expect(rel(MICRO.pillarL.width, MICRO_BOX)).toBeGreaterThanOrEqual(rel(GEOM.pillarL.width, SYMBOL_BOX) * 1.3);
  });

  it('favicon.svg is the 32 x 32 micro symbol on a Deep Forest Teal tile', () => {
    const svg = read('favicon.svg');
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain(`<rect width="32" height="32" rx="7" fill="${PALETTE.teal}"/>`);
    expect(svg).toContain(PALETTE.vermilion);
  });

  it('the lockups carry the wordmark in Inter and the signature in Cormorant Garamond', () => {
    for (const v of ['dark', 'light']) {
      const svg = SVGS[`images/brand/aedes-lockup-${v}.svg`] ?? '';
      expect(svg).toMatch(/font-family="'Inter'[^"]*"[^>]*>Aedes<\/text>/);
      expect(svg).toMatch(/font-family="'Cormorant Garamond'[^"]*"[^>]*>AEDES EMMANUELIS<\/text>/);
    }
  });
});

describe('rasters', () => {
  it.each(RASTER_TARGETS.map((t) => [t.file, t] as const))('%s exists and is square at its size', (file, target) => {
    const info = pngInfo(bytes(file));
    expect([info.width, info.height]).toEqual([target.size, target.size]);
    // RGBA where the tile has rounded, transparent corners; the full-bleed squares (apple-touch, maskable) carry no alpha need
    expect(target.kind === 'full-bleed' ? [2, 6] : [6]).toContain(info.colorType);
  });

  it('has the set the brief asks for: 16, 32, 48, 180 (apple-touch), 192, 512 and a maskable 512', () => {
    expect(RASTER_TARGETS.map((t) => `${t.file}:${String(t.size)}`)).toEqual([
      'favicon-16.png:16',
      'favicon-32.png:32',
      'favicon-48.png:48',
      'apple-touch-icon.png:180',
      'icon-192.png:192',
      'icon-512.png:512',
      'icon-maskable-512.png:512',
    ]);
  });

  it('og-image.png is 1200 x 630', () => {
    const info = pngInfo(bytes('og-image.png'));
    expect([info.width, info.height]).toEqual([OG_SIZE.width, OG_SIZE.height]);
    expect(bytes('og-image.png').length).toBeLessThan(300 * 1024); // link-preview crawlers drop heavy cards
  });

  it('favicon.ico packs PNG entries of 16, 32 and 48', () => {
    const ico = bytes('favicon.ico');
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, ICO_SIZES.length]);
    ICO_SIZES.forEach((size, i) => {
      const at = 6 + 16 * i;
      expect([ico[at], ico[at + 1]], `entry ${String(i)}`).toEqual([size, size]);
      const length = ico.readUInt32LE(at + 8);
      const offset = ico.readUInt32LE(at + 12);
      expect(offset + length).toBeLessThanOrEqual(ico.length);
      const info = pngInfo(ico.subarray(offset, offset + length));
      expect([info.width, info.height]).toEqual([size, size]);
    });
  });

  it('the maskable icon keeps the whole symbol inside the central 80% circle (W3C safe zone); the apple-touch icon is an opaque-ground square', () => {
    const inspect = (file: string) => {
      const target = RASTER_TARGETS.find((t) => t.file === file);
      const svg = rasterSvg(target as NonNullable<typeof target>);
      const m = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(svg);
      expect(m, file).not.toBeNull();
      const [tx, ty, s] = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
      const size = target?.size ?? 0;
      const corners = [
        [SYMBOL_BOX.x, SYMBOL_BOX.y],
        [SYMBOL_BOX.x + SYMBOL_BOX.width, SYMBOL_BOX.y],
        [SYMBOL_BOX.x, SYMBOL_BOX.y + SYMBOL_BOX.height],
        [SYMBOL_BOX.x + SYMBOL_BOX.width, SYMBOL_BOX.y + SYMBOL_BOX.height],
      ] as const;
      const reach = Math.max(...corners.map(([x, y]) => Math.hypot(tx + x * s - size / 2, ty + y * s - size / 2)));
      return { svg, reach, size };
    };
    const maskable = inspect('icon-maskable-512.png');
    expect(maskable.reach).toBeLessThanOrEqual(maskable.size * 0.4);
    expect(maskable.svg).toContain(`<rect width="512" height="512" fill="${PALETTE.teal}"/>`); // full bleed, no own corners
    const touch = inspect('apple-touch-icon.png');
    expect(touch.svg).toContain(`<rect width="180" height="180" fill="${PALETTE.teal}"/>`);
    expect(touch.reach).toBeLessThanOrEqual(touch.size * 0.5); // inside the square
  });
});

describe('site.webmanifest', () => {
  const manifest = JSON.parse(read('site.webmanifest')) as {
    name: string;
    short_name: string;
    start_url: string;
    display: string;
    theme_color: string;
    background_color: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };

  it('is committed exactly as generated', () => {
    expect(read('site.webmanifest')).toBe(buildManifest());
  });

  it('names the app Aedes and takes its colours from the identity: Deep Forest Teal for the bar, the dark canvas token behind the splash', () => {
    expect([manifest.name, manifest.short_name, manifest.start_url, manifest.display]).toEqual(['Aedes', 'Aedes', '/', 'standalone']);
    expect(manifest.theme_color).toBe(PALETTE.teal);
    expect(manifest.background_color).toBe(MANIFEST_COLORS.background);
    expect(manifest.background_color.toUpperCase()).toBe((tokens.dark.get('--bg-canvas') ?? '').toUpperCase());
  });

  it('lists icons that exist, at the declared size, with a maskable one', () => {
    for (const icon of manifest.icons) {
      const info = pngInfo(bytes(icon.src.slice(1)));
      expect(`${String(info.width)}x${String(info.height)}`).toBe(icon.sizes);
      expect(icon.type).toBe('image/png');
    }
    expect(manifest.icons.map((i) => `${i.purpose}:${i.sizes}`).sort()).toEqual(['any:192x192', 'any:512x512', 'maskable:512x512']);
  });
});

describe('index.html', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  it('links the icon set, the manifest and the Safari mask icon, with files that exist', () => {
    for (const link of [
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />',
      '<link rel="icon" href="/favicon.ico" sizes="48x48" />',
      '<link rel="manifest" href="/site.webmanifest" />',
      `<link rel="mask-icon" href="/images/brand/mask-icon.svg" color="${PALETTE.teal}" />`,
    ]) expect(html).toContain(link);
    for (const file of ['favicon.svg', 'favicon.ico', 'site.webmanifest', 'images/brand/mask-icon.svg', 'apple-touch-icon.png', 'og-image.png']) expect(existsSync(path.join(PUBLIC, file)), file).toBe(true);
    // the touch icon and the card are injected by the server (inject.go): the template keeps its slots
    expect(html).toContain('{{ if .AppleTouchIcon }}');
    expect(html).toContain('{{ if .OGImage }}');
  });

  it('theme-color follows the canvas token of each theme', () => {
    expect(html).toContain(`<meta name="theme-color" content="${tokens.dark.get('--bg-canvas')}" media="(prefers-color-scheme: dark)" />`);
    expect(html).toContain(`<meta name="theme-color" content="${tokens.light.get('--bg-canvas')}" media="(prefers-color-scheme: light)" />`);
  });
});

describe('the Aedes symbol in the UI', () => {
  it('BrandMark.tsx draws exactly the generated geometry (a change to one needs the other)', () => {
    const tsx = readFileSync(path.join(ROOT, 'src/ui/BrandMark.tsx'), 'utf8');
    for (const d of [GEOM.roof, GEOM.a, GEOM.lines]) expect(tsx).toContain(`d="${d}"`);
    for (const p of [GEOM.pillarL, GEOM.pillarR]) expect(tsx).toContain(`x="${p.x}" y="${p.y}" width="${p.width}" height="${p.height}" rx="${p.rx}"`);
    for (const k of GEOM.nodes) expect(tsx).toContain(`cx="${k.cx}" cy="${k.cy}" r="${k.r}"`);
    expect(tsx).toContain(`cx="${GEOM.centre.cx}" cy="${GEOM.centre.cy}" r="${GEOM.centre.r}" strokeWidth="${GEOM.centre.strokeWidth}"`);
    expect(tsx).toContain(`strokeWidth="${GEOM.roofWidth}"`);
    expect(tsx).not.toMatch(/<mask|<clipPath|<linearGradient/);
  });

  it('the Æ seal is gone from the sources', () => {
    for (const rel of ['src/features/limen/Monogram.tsx', 'src/features/spatium/AvatarFallback.tsx', 'src/features/limen/Limen.css', 'src/features/spatium/Spatium.css']) {
      expect(readFileSync(path.join(ROOT, rel), 'utf8'), rel).not.toMatch(/Æ|__seal/);
    }
  });
});

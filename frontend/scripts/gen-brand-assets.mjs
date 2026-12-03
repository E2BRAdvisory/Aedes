// @ts-check
/**
 * Writes the Aedes web icon set into public/ from the pure sources in brand-assets.mjs:
 *
 *   node scripts/gen-brand-assets.mjs            # SVG + manifest + PNG + favicon.ico + og-image.png
 *   node scripts/gen-brand-assets.mjs --check    # nothing is written: SVG and manifest must equal what the sources give, rasters must exist at their size
 *
 * Rasterisation uses the Chromium that @playwright/test already provides (`yarn playwright install chromium` once), so no
 * image library is added to the project; the Open Graph card is rendered from HTML with the bundled Inter and Cormorant
 * Garamond, so the text is the real typography. favicon.ico packs PNG entries (16, 32, 48), which every current browser reads.
 * Rasters are committed: Chromium's anti-aliasing can differ by a few levels between versions, so --check compares sizes, not pixels.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildManifest, buildSvgs, ICO_SIZES, OG_SIZE, ogHtml, RASTER_TARGETS, rasterSvg } from './brand-assets.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
const check = process.argv.includes('--check');

/** @param {Buffer} png @returns {{ width: number, height: number }} */
export function pngSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** ICONDIR + ICONDIRENTRY per image + the PNG payloads (a width/height byte of 0 means 256). @param {{ size: number, png: Buffer }[]} images */
export function packIco(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, at);
    head.writeUInt8(size >= 256 ? 0 : size, at + 1);
    head.writeUInt8(0, at + 2); // palette
    head.writeUInt8(0, at + 3);
    head.writeUInt16LE(1, at + 4); // planes
    head.writeUInt16LE(32, at + 6); // bits per pixel
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}

const MIME = /** @type {Record<string, string>} */ ({ '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' });

async function main() {
  const svgs = buildSvgs();
  const manifest = buildManifest();
  const problems = /** @type {string[]} */ ([]);

  for (const [name, content] of Object.entries({ ...svgs, 'site.webmanifest': manifest })) {
    const file = path.join(PUBLIC, name);
    if (check) {
      const current = await readFile(file, 'utf8').catch(() => null);
      if (current !== content) problems.push(`${name}: ${current === null ? 'missing' : 'differs from the generator output'}`);
    } else {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  }

  if (check) {
    const expected = [...RASTER_TARGETS.map((t) => [t.file, t.size, t.size]), ['og-image.png', OG_SIZE.width, OG_SIZE.height]];
    for (const [name, w, h] of /** @type {[string, number, number][]} */ (expected)) {
      const png = await readFile(path.join(PUBLIC, name)).catch(() => null);
      if (png === null) problems.push(`${name}: missing`);
      else if (pngSize(png).width !== w || pngSize(png).height !== h) problems.push(`${name}: not ${w}x${h}`);
    }
    if ((await readFile(path.join(PUBLIC, 'favicon.ico')).catch(() => null)) === null) problems.push('favicon.ico: missing');
    if (problems.length > 0) {
      console.error(`gen-brand-assets --check:\n  ${problems.join('\n  ')}`);
      process.exitCode = 1;
    } else console.log('gen-brand-assets --check: ok');
    return;
  }

  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    /** @type {Map<number, Buffer>} */
    const bySize = new Map();
    for (const target of RASTER_TARGETS) {
      await page.setViewportSize({ width: target.size, height: target.size });
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${rasterSvg(target).replace(/ width="\d+" height="\d+"/, ` width="${target.size}" height="${target.size}"`)}</body></html>`);
      const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: target.size, height: target.size } });
      await writeFile(path.join(PUBLIC, target.file), png);
      if (target.kind !== 'full-bleed') bySize.set(target.size, png);
    }
    await writeFile(path.join(PUBLIC, 'favicon.ico'), packIco(ICO_SIZES.map((size) => ({ size, png: /** @type {Buffer} */ (bySize.get(size)) }))));

    // Open Graph card: the page is served from a fake origin that maps onto public/, so /fonts/fonts.css and its woff2 files resolve.
    await page.route('http://aedes.invalid/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/og.html') return route.fulfill({ contentType: 'text/html', body: ogHtml({ fontsCssHref: '/fonts/fonts.css' }) });
      const body = await readFile(path.join(PUBLIC, decodeURIComponent(url.pathname))).catch(() => null);
      return body === null ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: MIME[path.extname(url.pathname)] ?? 'application/octet-stream', body });
    });
    await page.setViewportSize({ width: OG_SIZE.width, height: OG_SIZE.height });
    await page.goto('http://aedes.invalid/og.html');
    await page.evaluate('document.fonts.ready'); // a string: the script runs in the page, where `document` exists, not in Node
    await writeFile(path.join(PUBLIC, 'og-image.png'), await page.screenshot({ clip: { x: 0, y: 0, ...OG_SIZE } }));
  } finally {
    await browser.close();
  }
  console.log(`gen-brand-assets: ${Object.keys(svgs).length} SVG, manifest, ${RASTER_TARGETS.length} PNG, favicon.ico, og-image.png -> ${PUBLIC}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

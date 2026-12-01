// @vitest-environment node
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { build, type OutputFile } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { build as buildSite, hashTree } from '../../build.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

async function bundleUi(): Promise<{ outputFiles: OutputFile[] }> {
  const result = await build({
    absWorkingDir: ROOT,
    tsconfig: 'tsconfig.json',
    entryPoints: { ui: 'src/ui/index.ts' },
    bundle: true,
    write: false,
    outdir: 'virtual-out',
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome120', 'edge120', 'firefox120', 'safari17'],
    minify: true,
    entryNames: '[name]-[hash]',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  return { outputFiles: result.outputFiles };
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('how the primitive styles reach the bundle', () => {
  it('esbuild emits one stylesheet that holds every primitive, with base.css once and no @import left', async () => {
    const result = await bundleUi();
    const css = result.outputFiles.filter((file) => file.path.endsWith('.css'));
    expect(css).toHaveLength(1);
    const text = css[0]?.text ?? '';
    for (const cls of ['.ae-button', '.ae-dialog', '.ae-drawer', '.ae-toast', '.ae-tooltip', '.ae-menu', '.ae-tabs__tab', '.ae-switch', '.ae-slider', '.ae-select', '.ae-spinner', '.ae-icon', '.ae-visually-hidden']) {
      expect(text, cls).toContain(cls);
    }
    expect(text).not.toContain('@import');
    expect(text.match(/prefers-reduced-motion/g)?.length).toBeGreaterThanOrEqual(2);
    expect(text.match(/\.ae-visually-hidden/g)?.length).toBe(1);
  });

  it('writes no literal colours (hex or functions) and no third-party URLs into the stylesheet', async () => {
    const text = (await bundleUi()).outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? '';
    expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(text).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/);
    expect(text).not.toMatch(/https?:\/\//);
  });

  it('is deterministic: the same sources give the same bytes', async () => {
    const [a, b] = [await bundleUi(), await bundleUi()];
    expect(a.outputFiles.map((f) => [f.path, sha(f.text)])).toEqual(b.outputFiles.map((f) => [f.path, sha(f.text)]));
  });

  it('imports nothing from core, store, features, app or i18n (primitives stay dumb)', async () => {
    const result = await build({
      absWorkingDir: ROOT,
      entryPoints: ['src/ui/index.ts'],
      bundle: true,
      write: false,
      outdir: 'virtual-out',
      format: 'esm',
      platform: 'browser',
      metafile: true,
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      logLevel: 'silent',
    });
    const inputs = Object.keys(result.metafile.inputs).filter((input) => input.startsWith('src/'));
    expect(inputs.length).toBeGreaterThan(20);
    expect(inputs.filter((input) => /^src\/(core|store|features|app|i18n)\//.test(input))).toEqual([]);
  });
});

describe('the whole site build with the new public/ assets', () => {
  // Each full build copies and precompresses the 14 MB MediaPipe wasm runtime (P5-T16) and the 3.6 MB rnnoise.wasm (P5-T17) with a
  // synchronous brotli pass: 4-8 s alone, much more when the whole suite runs in parallel on a loaded machine. The work is split in two
  // steps with a budget of their own (build A once, then build B for the comparison) instead of one test that holds both builds under
  // a 20 s limit; the coverage is the same and the timeout is a ceiling for a stalled build, not a measure of speed.
  const BUILD_TIMEOUT_MS = 180_000; // 90 s was not enough once, with the whole suite and a typecheck running on one machine (the second build timed out)
  let base = '';
  let outA = '';
  let hashesA: Record<string, string> = {};

  beforeAll(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    base = await mkdtemp(path.join(tmpdir(), 'aedes-p4t02-'));
    outA = path.join(base, 'a');
    await buildSite({ outDir: outA, copyTo: null, silent: true });
    hashesA = await hashTree(outA);
  }, BUILD_TIMEOUT_MS);

  afterAll(async () => {
    const { rm } = await import('node:fs/promises');
    if (base !== '') await rm(base, { recursive: true, force: true });
  });

  it('is deterministic: a second build gives the same tree', async () => {
    const path = await import('node:path');
    const outB = path.join(base, 'b');
    await buildSite({ outDir: outB, copyTo: null, silent: true });
    expect(await hashTree(outB)).toEqual(hashesA);
  }, BUILD_TIMEOUT_MS);

  it('links fonts.css and tokens.css, and copies fonts, sounds and favicon verbatim', async () => {
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const html = await readFile(path.join(outA, 'index.html'), 'utf8');
    expect(html).toContain('<link rel="stylesheet" href="/fonts/fonts.css" />');
    expect(html).toContain('<link rel="stylesheet" href="/tokens.css" />');
    expect(html.indexOf('/fonts/fonts.css')).toBeLessThan(html.indexOf('/tokens.css'));

    for (const file of ['favicon.svg', 'tokens.css', 'fonts/fonts.css', 'fonts/inter-latin-wght-normal.woff2', 'sounds/join.wav', 'sounds/emoji.wav']) {
      expect(hashesA[file], file).toBeDefined();
      const source = await readFile(path.join(ROOT, 'public', file));
      expect(hashesA[file], `${file} is copied verbatim`).toBe(createHash('sha256').update(source).digest('hex'));
    }
    // woff2 is already compressed: no .br/.gz siblings; the CSS gets them
    expect(Object.keys(hashesA).some((file) => /\.woff2\.(?:br|gz)$/.test(file))).toBe(false);
    expect(hashesA['fonts/fonts.css.br']).toBeDefined();
  });
});

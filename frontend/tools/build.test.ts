// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  KNOWN_PLACEHOLDERS,
  build,
  copyToEmbedDir,
  createDevBuild,
  devManifest,
  discoverEntries,
  fillDevPlaceholders,
  hashTree,
  renderIndexHtml,
  templateStructureError,
  unknownPlaceholders,
} from '../build.mjs';

const realRoot = path.resolve(import.meta.dirname, '..');
const INDEX = `<!doctype html><html><head><title>{{ .Title }}</title>\n<!--aedes:assets-->\n</head><body><div id="root"></div></body></html>\n`;
const BIG = `export const filler = ${JSON.stringify('aedes '.repeat(400))};\n`;

let scratch: string;
let fixture: string;

async function write(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** A tiny project with every kind of entry (no React: the temp dir has no node_modules). */
async function makeFixture(root: string, opts: { index?: string; withTokens?: boolean } = {}) {
  await write(path.join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n');
  await write(path.join(root, 'index.html'), opts.index ?? INDEX);
  await write(path.join(root, 'src/main.tsx'), `${BIG}document.getElementById('root')?.append('hello');\n`);
  await write(path.join(root, 'src/embed/widget.ts'), `${BIG}(globalThis as { AedesWidget?: string }).AedesWidget = 'w';\n`);
  await write(path.join(root, 'src/embed/iframe-api.ts'), `${BIG}(globalThis as { AedesIframeApi?: string }).AedesIframeApi = 'i';\n`);
  await write(path.join(root, 'src/core/media/vbg/vbg.worker.ts'), `${BIG}self.postMessage(filler.length);\n`);
  await write(path.join(root, 'src/core/media/noise/rnnoise.worklet.ts'), `${BIG}console.log(filler.length);\n`);
  await write(path.join(root, 'public/lang/en/common.json'), JSON.stringify({ hello: 'x'.repeat(600) }));
  await write(path.join(root, 'public/fonts/inter.woff2'), 'not-really-a-font');
  if (opts.withTokens === true) await write(path.join(root, 'public/tokens.css'), `:root { --accent-primary: #2F7D5B; }\n${' '.repeat(600)}`);
}

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'aedes-build-test-'));
  fixture = path.join(scratch, 'project');
  await makeFixture(fixture, { withTokens: true });
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('build determinism', () => {
  it('produces identical file hashes on two consecutive builds of the real project', async () => {
    const a = path.join(scratch, 'real-a');
    const b = path.join(scratch, 'real-b');
    await build({ root: realRoot, outDir: a, copyTo: null, silent: true });
    await build({ root: realRoot, outDir: b, copyTo: null, silent: true });

    const first = await hashTree(a);
    const second = await hashTree(b);
    expect(Object.keys(first).length).toBeGreaterThan(3);
    expect(second).toEqual(first);
    // the attribution that legalComments:'none' drops from the chunks: every bundled package, with its licence text
    const notices = await readFile(path.join(a, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    for (const pkg of ['react ', 'react-dom ', 'zustand ', 'yjs ', 'fabric ', '@tiptap/core ', 'react-markdown ', 'qrcode-generator ', '@mediapipe/tasks-vision ']) {
      expect(notices, pkg).toContain(`\n${pkg}`);
    }
    expect(notices).toMatch(/Permission is hereby granted, free of charge/);
    expect(first['THIRD_PARTY_NOTICES.txt.br']).toBeDefined(); // precompressed like any text file
    // two real esbuild runs of the whole app: ~27 s when the whole suite runs in parallel, so 60 s left little room on a loaded runner
  }, 120_000);

  it('produces identical hashes for a fixture with every entry kind', async () => {
    const a = path.join(scratch, 'fx-a');
    const b = path.join(scratch, 'fx-b');
    await build({ root: fixture, outDir: a, copyTo: null, silent: true });
    await build({ root: fixture, outDir: b, copyTo: null, silent: true });
    expect(await hashTree(b)).toEqual(await hashTree(a));
  }, 60_000);
});

describe('build output', () => {
  let out: string;
  let manifest: Record<string, { js: string; css?: string }>;

  beforeAll(async () => {
    out = path.join(scratch, 'out');
    manifest = await build({ root: fixture, outDir: out, copyTo: null, silent: true });
  }, 60_000);

  it('emits app, workers and worklets with content hashes and embed entries with stable names', () => {
    expect(Object.keys(manifest).sort()).toEqual([
      'app',
      'core/media/noise/rnnoise.worklet',
      'core/media/vbg/vbg.worker',
      'embed/iframe-api',
      'embed/widget',
    ]);
    expect(manifest['app']?.js).toMatch(/^\/assets\/app-[A-Z0-9]{8}\.js$/);
    expect(manifest['core/media/vbg/vbg.worker']?.js).toMatch(/^\/assets\/workers\/core\/media\/vbg\/vbg\.worker-[A-Z0-9]{8}\.js$/);
    expect(manifest['core/media/noise/rnnoise.worklet']?.js).toMatch(/^\/assets\/workers\/.+rnnoise\.worklet-[A-Z0-9]{8}\.js$/);
    expect(manifest['embed/widget']?.js).toBe('/embed/widget.js');
    expect(manifest['embed/iframe-api']?.js).toBe('/embed/iframe-api.js');
    for (const entry of Object.values(manifest)) expect(existsSync(path.join(out, entry.js))).toBe(true);
  });

  it('writes asset-manifest.json matching the returned manifest', async () => {
    const onDisk = JSON.parse(await readFile(path.join(out, 'asset-manifest.json'), 'utf8')) as { version: number; entries: unknown };
    expect(onDisk.version).toBe(1);
    expect(onDisk.entries).toEqual(manifest);
  });

  it('keeps the Go placeholders of index.html and injects the hashed script and tokens link', async () => {
    const html = await readFile(path.join(out, 'index.html'), 'utf8');
    expect(html).toContain('{{ .Title }}');
    expect(html).not.toContain('<!--aedes:assets-->');
    expect(html).toContain('<link rel="stylesheet" href="/tokens.css" />');
    expect(html).toContain(`<script type="module" src="${manifest['app']?.js ?? 'missing'}"></script>`);
    // no inline script: CSP is 'self' (the JSON-LD data block is the only inline <script>, and it is not executable)
    expect(html).not.toMatch(/<script(?![^>]*(?:\bsrc=|application\/ld\+json))/);
  });

  it('copies public/ verbatim', async () => {
    expect(await readFile(path.join(out, 'fonts/inter.woff2'), 'utf8')).toBe('not-really-a-font');
    expect(existsSync(path.join(out, 'lang/en/common.json'))).toBe(true);
    expect(existsSync(path.join(out, 'tokens.css'))).toBe(true);
  });

  it('precompresses compressible files (.br and .gz round-trip) and skips index.html and woff2', async () => {
    const js = path.join(out, (manifest['app']?.js ?? '').slice(1));
    const original = await readFile(js);
    expect(brotliDecompressSync(await readFile(`${js}.br`)).equals(original)).toBe(true);
    const gz = await readFile(`${js}.gz`);
    expect(gunzipSync(gz).equals(original)).toBe(true);
    expect(gz[9]).toBe(3); // OS byte pinned so macOS and Linux builds agree

    expect(existsSync(path.join(out, 'lang/en/common.json.br'))).toBe(true);
    expect(existsSync(path.join(out, 'index.html.br'))).toBe(false);
    expect(existsSync(path.join(out, 'index.html.gz'))).toBe(false);
    expect(existsSync(path.join(out, 'fonts/inter.woff2.br'))).toBe(false);
  });

  it('skips entries that do not exist yet but requires the SPA entry', async () => {
    const minimal = path.join(scratch, 'minimal');
    await write(path.join(minimal, 'src/main.tsx'), 'export {};\n');
    const entries = await discoverEntries(minimal);
    expect(entries).toEqual({ app: 'src/main.tsx', embed: {}, workers: {} });

    const empty = path.join(scratch, 'empty');
    await mkdir(empty, { recursive: true });
    await expect(discoverEntries(empty)).rejects.toThrow(/missing SPA entry/);
  });
});

describe('index.html contract', () => {
  it('rejects placeholders outside the contract', async () => {
    const bad = path.join(scratch, 'bad-placeholder');
    await makeFixture(bad, { index: INDEX.replace('</title>', '</title>{{ .Secret }}') });
    await expect(build({ root: bad, outDir: path.join(scratch, 'bad-out'), copyTo: null, silent: true })).rejects.toThrow(/unknown placeholders: Secret/);
    expect(unknownPlaceholders('{{ .Title }} {{.Nope}}')).toEqual(['Nope']);
  });

  it('requires exactly one assets marker', () => {
    const assets = { css: [], js: ['/a.js'], tokens: false };
    expect(() => renderIndexHtml('<head></head>', assets)).toThrow(/exactly one/);
    expect(() => renderIndexHtml('<!--aedes:assets--><!--aedes:assets-->', assets)).toThrow(/exactly one/);
  });

  it('fills the placeholders with development defaults and drops empty optional blocks', () => {
    const html = fillDevPlaceholders('<title>{{ .Title }}</title>{{.AppVersion}}{{ if .OGImage }}<i>{{ .OGImage }}</i>{{ end }}|{{ if .OGType }}<b>{{ .OGType }}</b>{{ end }}');
    expect(html).toBe('<title>Aedes (dev)</title>dev|<b>website</b>');
    expect(fillDevPlaceholders('{{ if .OGImage }}<i>{{ .OGImage }}</i>{{ end }}', { OGImage: '/x.png' })).toBe('<i>/x.png</i>');
  });

  it('accepts only `if .Field` / `end` as template control and checks they are balanced', () => {
    expect(unknownPlaceholders('{{ if .OGImage }}{{ .OGImage }}{{ end }}')).toEqual([]);
    expect(unknownPlaceholders('{{ range .Title }}{{ end }}')).toEqual(['range .Title']);
    expect(unknownPlaceholders('{{ if .Nope }}x{{ end }}')).toEqual(['Nope']);
    expect(templateStructureError('{{ if .OGImage }}x{{ end }}')).toBeNull();
    expect(templateStructureError('{{ if .OGImage }}x')).toMatch(/without \{\{ end/);
    expect(templateStructureError('x{{ end }}')).toMatch(/without \{\{ if/);
    expect(templateStructureError('{{ if .Title }}{{ if .OGURL }}{{ end }}{{ end }}')).toMatch(/nested/);
  });

  it('keeps the real index.html in step with the placeholder contract (every field has a slot, no stray field)', async () => {
    const real = await readFile(path.join(realRoot, 'index.html'), 'utf8');
    expect(unknownPlaceholders(real)).toEqual([]);
    expect(templateStructureError(real)).toBeNull();
    for (const field of KNOWN_PLACEHOLDERS) expect(real).toMatch(new RegExp(`\\{\\{\\s*\\.${field}\\s*\\}\\}`));
    // Open Graph slots and the JSON-LD data block required by P1-T07
    for (const og of ['og:type', 'og:site_name', 'og:title', 'og:description', 'og:image', 'og:url']) expect(real).toContain(`property="${og}"`);
    expect(real).toContain('<script type="application/ld+json">{{ .JSONLD }}</script>');
    expect(real).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />'); // static: created by P4-T02
  });

  it('rejects a template with unbalanced control actions at build time', async () => {
    const bad = path.join(scratch, 'bad-structure');
    await makeFixture(bad, { index: INDEX.replace('</title>', '</title>{{ if .Canonical }}') });
    await expect(build({ root: bad, outDir: path.join(scratch, 'bad-structure-out'), copyTo: null, silent: true })).rejects.toThrow(/template error/);
  });
});

describe('output directory safety', () => {
  async function snapshot(root: string): Promise<Record<string, string>> {
    return hashTree(root);
  }

  async function fixtureWithNeighbours(name: string) {
    const root = path.join(scratch, name, 'frontend');
    await makeFixture(root);
    await write(path.join(scratch, name, 'backend/internal/web/embed.go'), 'package web\n');
    await write(path.join(root, 'notes/keep.txt'), 'precious');
    return root;
  }

  it.each(['src', 'public', '../backend/internal/web', 'notes', '.', '..'])('refuses --out %s and leaves every file untouched', async (rel) => {
    const root = await fixtureWithNeighbours(`guard-${rel.replace(/[./]/g, '_')}`);
    const before = await snapshot(path.dirname(root));
    await expect(build({ root, outDir: path.resolve(root, rel), copyTo: null, silent: true })).rejects.toThrow(/refusing to/);
    expect(await snapshot(path.dirname(root))).toEqual(before);
  });

  it('refuses a non-empty directory without the build marker, even when it only holds one file', async () => {
    const root = await fixtureWithNeighbours('guard-single');
    const out = path.join(root, 'out-dir');
    await write(path.join(out, 'unrelated.txt'), 'x');
    await expect(build({ root, outDir: out, copyTo: null, silent: true })).rejects.toThrow(/asset-manifest\.json/);
    expect(existsSync(path.join(out, 'unrelated.txt'))).toBe(true);
  });

  it('wipes a missing, empty, dotfile-only or previously built directory', async () => {
    const root = await fixtureWithNeighbours('guard-ok');
    const missing = path.join(root, 'o-missing');
    const empty = path.join(root, 'o-empty');
    const dots = path.join(root, 'o-dots');
    await mkdir(empty, { recursive: true });
    await write(path.join(dots, '.keep'), '');
    for (const out of [missing, empty, dots]) {
      await build({ root, outDir: out, copyTo: null, silent: true });
      expect(existsSync(path.join(out, 'index.html'))).toBe(true);
    }
    // a second build over the first one (marker present) is fine and drops stale files
    await write(path.join(missing, 'stale.js'), 'old');
    await build({ root, outDir: missing, copyTo: null, silent: true });
    expect(existsSync(path.join(missing, 'stale.js'))).toBe(false);
  });

  it('does not lock itself out after a failed build', async () => {
    const root = await fixtureWithNeighbours('guard-retry');
    const out = path.join(root, 'o-retry');
    const good = await readFile(path.join(root, 'src/main.tsx'), 'utf8');
    await write(path.join(root, 'src/main.tsx'), 'export const = ;\n');
    await expect(build({ root, outDir: out, copyTo: null, silent: true })).rejects.toThrow();
    await write(path.join(root, 'src/main.tsx'), good);
    await build({ root, outDir: out, copyTo: null, silent: true });
    expect(existsSync(path.join(out, 'index.html'))).toBe(true);
  });

  it('checks the embed directory before building anything', async () => {
    const root = await fixtureWithNeighbours('guard-embed');
    const embed = path.resolve(root, '../backend/internal/web');
    const out = path.join(root, 'o-embed');
    const before = await snapshot(path.dirname(root));
    await expect(build({ root, outDir: out, copyTo: embed, silent: true })).rejects.toThrow(/embed directory/);
    expect(existsSync(out)).toBe(false);
    expect(await snapshot(path.dirname(root))).toEqual(before);
  });
});

describe('copy to the Go embed directory', () => {
  it('refuses a directory that is not a previous build and leaves it intact', async () => {
    const dist = path.join(scratch, 'dist-refuse');
    await write(path.join(dist, 'index.html'), 'new');
    const target = path.join(scratch, 'refuse/internal/web');
    await write(path.join(target, 'embed.go'), 'package web\n');
    await expect(copyToEmbedDir(dist, target)).rejects.toThrow(/refusing to wipe/);
    expect(await readFile(path.join(target, 'embed.go'), 'utf8')).toBe('package web\n');
    expect(existsSync(path.join(target, 'index.html'))).toBe(false);
  });

  it('replaces stale output, keeps dotfiles, and creates the directory when missing', async () => {
    const dist = path.join(scratch, 'dist-src');
    await write(path.join(dist, 'index.html'), 'new');
    await write(path.join(dist, 'assets/app-NEW.js'), 'new');

    const target = path.join(scratch, 'backend/internal/web/dist');
    await copyToEmbedDir(dist, target); // directory does not exist yet
    expect(await readFile(path.join(target, 'index.html'), 'utf8')).toBe('new');

    await write(path.join(target, '.keep'), '');
    await write(path.join(target, 'asset-manifest.json'), '{}');
    await write(path.join(target, 'assets/app-OLD.js'), 'old');
    await copyToEmbedDir(dist, target);

    expect(existsSync(path.join(target, '.keep'))).toBe(true);
    expect(existsSync(path.join(target, 'assets/app-OLD.js'))).toBe(false);
    expect(existsSync(path.join(target, 'assets/app-NEW.js'))).toBe(true);
  });
});

describe('development manifest', () => {
  it('lists unhashed URLs for every entry kind, mirroring the production manifest keys', async () => {
    const entries = await discoverEntries(fixture);
    const manifest = await devManifest(entries, path.join(scratch, 'no-css-dir'));
    expect(manifest).toEqual({
      app: { js: '/assets/app.js' },
      'core/media/noise/rnnoise.worklet': { js: '/assets/workers/core/media/noise/rnnoise.worklet.js' },
      'core/media/vbg/vbg.worker': { js: '/assets/workers/core/media/vbg/vbg.worker.js' },
      'embed/iframe-api': { js: '/embed/iframe-api.js' },
      'embed/widget': { js: '/embed/widget.js' },
    });
  });

  it('is rewritten after every rebuild and points at files that exist', async () => {
    const root = path.join(scratch, 'dev-project');
    await makeFixture(root);
    const outDir = path.join(scratch, 'dev-out');
    const devBuild = await createDevBuild({ root, outDir, logLevel: 'silent' });
    try {
      const manifestFile = path.join(outDir, 'asset-manifest.json');
      const readEntries = async () => (JSON.parse(await readFile(manifestFile, 'utf8')) as { entries: Record<string, { js: string }> }).entries;
      // the directory is claimed with an empty manifest before the first build; wait for the real one
      await expect.poll(async () => Object.keys(await readEntries().catch(() => ({}))).length, { timeout: 10_000 }).toBeGreaterThan(0);
      const first = { entries: await readEntries() };
      expect(Object.keys(first.entries)).toContain('core/media/vbg/vbg.worker');
      for (const entry of Object.values(first.entries)) await expect.poll(() => existsSync(path.join(outDir, entry.js)), { timeout: 10_000 }).toBe(true);

      await rm(manifestFile); // a rebuild must write it again
      await write(path.join(root, 'src/main.tsx'), `${BIG}document.title = 'changed';\n`);
      await expect.poll(() => existsSync(manifestFile), { timeout: 10_000 }).toBe(true);
    } finally {
      await devBuild.stop();
    }
  }, 30_000);
});

describe('typecheck separation', () => {
  it('does not expose Node types to application code in src/', async () => {
    const { spawnSync } = await import('node:child_process');
    const probeDir = path.join(scratch, 'typecheck-probe');
    await write(path.join(probeDir, 'src/probe.ts'), `export const a = process.env['X'];\nexport const b = Buffer.from('x');\n`);
    await write(path.join(probeDir, 'tsconfig.json'), JSON.stringify({ extends: path.join(realRoot, 'tsconfig.json'), include: ['src'], exclude: [] }));
    const tsc = path.join(realRoot, 'node_modules/typescript/bin/tsc');
    const result = spawnSync(process.execPath, [tsc, '--noEmit', '-p', path.join(probeDir, 'tsconfig.json')], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/Cannot find name 'process'/);
    expect(result.stdout).toMatch(/Cannot find name 'Buffer'/);
  }, 60_000);
});

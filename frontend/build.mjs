// @ts-check
/**
 * Aedes frontend build (esbuild).
 *
 *   node build.mjs build [--out <dir>] [--no-copy]   production bundle -> dist/ (+ copy into the Go embed dir)
 *   node build.mjs dev   [--port <n>]                esbuild watch + dev server proxying backend routes to Go (tools/devRoutes.mjs)
 *
 * Output layout (production):
 *   dist/index.html                          template for the Go `web` package (html/template placeholders kept)
 *   dist/assets/app-<hash>.{js,css}          SPA entry (code splitting on, chunks in dist/assets/chunks)
 *   dist/assets/workers/**-<hash>.js         every src/**\/*.worker.ts and src/**\/*.worklet.ts (classic-script safe iife)
 *   dist/embed/{iframe-api,widget}.js        third-party entries: STABLE names (they are public URLs), iife
 *   dist/asset-manifest.json                 logical entry name -> hashed URL (workers/worklets are looked up here)
 *   dist/THIRD_PARTY_NOTICES.txt             licences of the npm packages in the bundle (legalComments stay off: tools/thirdPartyNotices.mjs)
 *   dist/**\/*.{br,gz}                        precompressed siblings of compressible files (not index.html: it is rendered per request)
 *   dist/<public/**>                         public/ copied verbatim (tokens.css, fonts, lang, wasm, ...)
 *
 * The build is deterministic: no timestamps, sorted traversal, content hashes only, gzip OS byte pinned.
 *
 * Cache rule that follows from the layout (for the Go `web` package, P1-T07):
 *   /assets/**                      content-hashed  -> `Cache-Control: public, max-age=31536000, immutable`
 *   everything else                 stable names    -> `no-cache` + ETag (index.html: `no-store`, it is rendered per request):
 *                                   asset-manifest.json, embed/*.js (public URLs for third parties), tokens.css,
 *                                   fonts/, lang/, images/, sounds/, vbg/, favicon.svg, *.wasm from public/.
 *
 * Output safety: the output directory is wiped only when it does not exist, is empty (dotfiles aside) or holds the
 * `asset-manifest.json` of a previous build; any other directory (src/, ../backend/internal/web, ...) is an error and is not touched.
 */
import { createHash } from 'node:crypto';
import { constants as zc, brotliCompressSync, gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { build as esbuild, context as esbuildContext, formatMessages } from 'esbuild';

import { createDevServer } from './tools/devServer.mjs';
import { writeThirdPartyNotices } from './tools/thirdPartyNotices.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Browsers we ship to (see Context/Analisi.md browser matrix: Chrome/Edge/Firefox >= 120, Safari >= 17). */
const TARGET = ['es2022', 'chrome120', 'edge120', 'firefox120', 'safari17'];

/**
 * Fields of the Go template data that `web/inject.go` fills into index.html (html/template, flat names).
 * The build refuses any other `{{ .Name }}` so that the contract cannot drift silently. Template control is
 * limited to `{{ if .Name }}...{{ end }}` (no nesting) to omit optional tags when a value is empty.
 */
export const KNOWN_PLACEHOLDERS = [
  'Title', // <title>, brand.app.title
  'Description', // <meta name="description">, brand.app.description
  'Canonical', // <link rel="canonical"> href (optional: omitted when empty)
  'AppVersion', // <meta name="aedes-version">
  'AppleTouchIcon', // <link rel="apple-touch-icon"> href, brand.site apple touch icon path (optional)
  'OGType', // og:type, brand.og.type (default "website")
  'OGSiteName', // og:site_name, brand.og.site_name
  'OGTitle', // og:title, brand.og.title (fallback Title)
  'OGDescription', // og:description, brand.og.description (fallback Description)
  'OGImage', // og:image, brand.og.image (optional)
  'OGURL', // og:url, brand.og.url (optional)
  'JSONLD', // body of <script type="application/ld+json">; a template.JS holding marshalled JSON (optional)
];
export const ASSETS_MARKER = '<!--aedes:assets-->';

/** Extensions worth precompressing; already compressed formats (woff2, webp, png, mp3, ...) are skipped. */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.wasm', '.txt', '.xml', '.map', '.webmanifest']);
const MIN_COMPRESS_BYTES = 512;
/**
 * Brotli quality 11 takes ~40 s on the 14 MB MediaPipe wasm and ~4 s on the 1.3 MB pdf.js worker (P5-T06): files above this size
 * use quality 9 (still deterministic, a few percent larger). The builds of the test suites run this twice.
 */
const LARGE_FILE_BYTES = 1024 * 1024;
/** Rendered per request by the Go `web` package (placeholders): a precompressed copy would serve the raw template. */
const NEVER_PRECOMPRESS = new Set(['index.html']);

/**
 * @typedef {object} Entries
 * @property {string} app                                      relative path of the SPA entry
 * @property {Record<string, string>} embed                    logical name (`embed/widget`) -> relative file
 * @property {Record<string, string>} workers                  logical name (`core/media/vbg/vbg.worker`) -> relative file
 */

/** @param {string} dir @returns {Promise<string[]>} sorted relative file paths (posix separators) */
async function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  return names
    .filter((d) => d.isFile())
    .map((d) => path.relative(dir, path.join(d.parentPath, d.name)).split(path.sep).join('/'))
    .sort();
}

/**
 * Find the esbuild entry points of a project. Missing optional entries are skipped so that tasks can land
 * independently; the SPA entry is mandatory.
 * @param {string} root
 * @returns {Promise<Entries>}
 */
export async function discoverEntries(root) {
  const app = 'src/main.tsx';
  if (!existsSync(path.join(root, app))) throw new Error(`build: missing SPA entry ${app}`);

  /** @type {Record<string, string>} */
  const embed = {};
  for (const name of ['iframe-api', 'widget']) {
    const file = `src/embed/${name}.ts`;
    if (existsSync(path.join(root, file))) embed[`embed/${name}`] = file;
  }

  /** @type {Record<string, string>} */
  const workers = {};
  for (const rel of await listFiles(path.join(root, 'src'))) {
    if (/\.(worker|worklet)\.ts$/.test(rel)) workers[rel.replace(/\.ts$/, '')] = `src/${rel}`;
  }
  return { app, embed, workers };
}

/**
 * Replace the assets marker of index.html with stylesheet/script tags. No inline code: CSP is 'self' only.
 * @param {string} template
 * @param {{ css: string[], js: string[], tokens: boolean }} assets URLs starting with `/`
 */
export function renderIndexHtml(template, assets) {
  if (template.split(ASSETS_MARKER).length !== 2) {
    throw new Error(`build: index.html must contain exactly one ${ASSETS_MARKER} marker`);
  }
  const tags = [];
  if (assets.tokens) tags.push('<link rel="stylesheet" href="/tokens.css" />');
  for (const href of assets.css) tags.push(`<link rel="stylesheet" href="${href}" />`);
  for (const src of assets.js) tags.push(`<script type="module" src="${src}"></script>`);
  return template.replace(ASSETS_MARKER, tags.join('\n    '));
}

/**
 * Template actions that are not part of the contract: unknown field names, or control actions other than `if .Name` / `end`.
 * @param {string} html @returns {string[]}
 */
export function unknownPlaceholders(html) {
  /** @type {Set<string>} */
  const bad = new Set();
  for (const match of html.matchAll(/\{\{-?\s*([^}]*?)\s*-?\}\}/g)) {
    const action = match[1] ?? '';
    if (action === 'end') continue;
    const field = /^(?:if\s+)?\.(\w+)$/.exec(action)?.[1];
    if (field === undefined) bad.add(action);
    else if (!KNOWN_PLACEHOLDERS.includes(field)) bad.add(field);
  }
  return [...bad].sort();
}

/**
 * Structural check of `if`/`end` (balanced, not nested).
 * @param {string} html @returns {string | null} problem description
 */
export function templateStructureError(html) {
  let open = false;
  for (const match of html.matchAll(/\{\{-?\s*(if\s+\.\w+|end)\s*-?\}\}/g)) {
    const isIf = (match[1] ?? '').startsWith('if');
    if (isIf && open) return 'nested {{ if }} is not supported';
    if (!isIf && !open) return '{{ end }} without {{ if }}';
    open = isIf;
  }
  return open ? '{{ if }} without {{ end }}' : null;
}

/**
 * Static values used by `yarn dev`, where no Go server renders the template.
 * @param {string} html
 * @param {Record<string, string>} [values]
 */
export function fillDevPlaceholders(html, values = {}) {
  /** @type {Record<string, string>} */
  const defaults = {
    Title: 'Aedes (dev)',
    Description: 'Aedes development build',
    Canonical: '',
    AppVersion: 'dev',
    AppleTouchIcon: '',
    OGType: 'website',
    OGSiteName: 'Aedes',
    OGTitle: 'Aedes (dev)',
    OGDescription: 'Aedes development build',
    OGImage: '',
    OGURL: '',
    JSONLD: '',
    ...values,
  };
  const withConditionals = html.replace(
    /\{\{-?\s*if\s+\.(\w+)\s*-?\}\}([\s\S]*?)\{\{-?\s*end\s*-?\}\}/g,
    (_match, /** @type {string} */ name, /** @type {string} */ body) => ((defaults[name] ?? '') === '' ? '' : body),
  );
  return withConditionals.replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_match, /** @type {string} */ name) => defaults[name] ?? '');
}

/**
 * Write `.br` and `.gz` siblings of compressible files (only when they are smaller than the original).
 * @param {string} dir
 * @returns {Promise<string[]>} relative paths of the compressed files written
 */
export async function precompress(dir) {
  /** @type {string[]} */
  const written = [];
  for (const rel of await listFiles(dir)) {
    if (rel.endsWith('.br') || rel.endsWith('.gz') || NEVER_PRECOMPRESS.has(rel)) continue;
    if (!COMPRESSIBLE.has(path.extname(rel).toLowerCase())) continue;
    const file = path.join(dir, rel);
    const data = await readFile(file);
    if (data.length < MIN_COMPRESS_BYTES) continue;

    const br = brotliCompressSync(data, {
      params: {
        [zc.BROTLI_PARAM_QUALITY]: data.length > LARGE_FILE_BYTES ? 9 : 11,
        [zc.BROTLI_PARAM_SIZE_HINT]: data.length,
        [zc.BROTLI_PARAM_MODE]: zc.BROTLI_MODE_TEXT,
      },
    });
    const gz = gzipSync(data, { level: 9 });
    // The gzip header OS byte depends on the platform zlib was built for; pin it to "Unix" so that a macOS
    // and a Linux (Docker) build produce byte-identical archives.
    gz[9] = 3;

    if (br.length < data.length) {
      await writeFile(`${file}.br`, br);
      written.push(`${rel}.br`);
    }
    if (gz.length < data.length) {
      await writeFile(`${file}.gz`, gz);
      written.push(`${rel}.gz`);
    }
  }
  return written;
}

/** Files of the MediaPipe wasm runtime served from `/vbg/wasm/` (classic worker: the non-module variant only). */
export const VBG_RUNTIME_FILES = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

/**
 * Copy the MediaPipe wasm runtime from the installed npm package into `<outDir>/vbg/wasm/` (self-hosted: the CSP has no CDN).
 * The model (`public/vbg/selfie_segmenter.tflite`, provenance in `third_party/vbg/README.md`) is committed and copied with `public/`; a project without `public/vbg/`
 * (test fixtures) has no virtual background and needs no runtime.
 * @param {string} root @param {string} outDir
 */
export async function copyVbgRuntime(root, outDir) {
  if (!existsSync(path.join(root, 'public', 'vbg'))) return;
  const from = path.join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
  const to = path.join(outDir, 'vbg', 'wasm');
  await mkdir(to, { recursive: true });
  for (const name of VBG_RUNTIME_FILES) {
    const src = path.join(from, name);
    if (!existsSync(src)) throw new Error(`build: ${src} is missing (run yarn install: @mediapipe/tasks-vision provides the wasm runtime)`);
    await cp(src, path.join(to, name));
  }
}

/** Marker written by every build; its presence proves that a directory is ours to wipe. */
export const BUILD_MARKER = 'asset-manifest.json';

/**
 * Throw unless `dir` may be wiped: missing, empty (dotfiles such as `.keep` aside) or carrying a previous build's marker.
 * @param {string} dir @param {string} what
 */
export async function assertWipeable(dir, what) {
  if (!existsSync(dir)) return;
  const entries = await readdir(dir);
  if (entries.includes(BUILD_MARKER) || entries.every((e) => e.startsWith('.'))) return;
  throw new Error(`build: refusing to wipe ${what} ${dir}: it is not empty and has no ${BUILD_MARKER} from a previous build`);
}

/**
 * Replace the content of the Go embed directory with the fresh bundle. Dotfiles (a committed `.keep`) survive.
 * Refuses (touching nothing) when the target holds anything that is not a previous build.
 * @param {string} distDir @param {string} target
 */
export async function copyToEmbedDir(distDir, target) {
  await assertWipeable(target, 'embed directory');
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(target)) {
    if (!entry.startsWith('.')) await rm(path.join(target, entry), { recursive: true, force: true });
  }
  await cp(distDir, target, { recursive: true });
}

/**
 * @param {import('esbuild').BuildResult} result
 * @returns {import('esbuild').Metafile}
 */
function metafileOf(result) {
  if (result.metafile === undefined) throw new Error('build: esbuild did not return a metafile');
  return result.metafile;
}

/**
 * @param {string} root
 * @returns {import('esbuild').BuildOptions}
 */
function commonOptions(root) {
  return {
    absWorkingDir: root,
    tsconfig: 'tsconfig.json',
    bundle: true,
    platform: 'browser',
    target: TARGET,
    charset: 'utf8',
    legalComments: 'none',
    metafile: true,
    loader: { '.woff2': 'file', '.webp': 'file', '.png': 'file', '.svg': 'file', '.wasm': 'file', '.mp3': 'file', '.ogg': 'file' },
  };
}

/**
 * Production build. Returns the asset manifest.
 * @param {{ root?: string, outDir?: string, copyTo?: string | null, silent?: boolean }} [options]
 *   `copyTo`: Go embed directory (default `<root>/../backend/internal/web/dist`; `null` disables the copy).
 */
export async function build(options = {}) {
  const root = options.root ?? ROOT;
  const outDir = options.outDir ?? path.join(root, 'dist');
  const copyTo = options.copyTo === undefined ? path.resolve(root, '../backend/internal/web/dist') : options.copyTo;
  /** @type {import('esbuild').LogLevel} */
  const logLevel = options.silent ? 'silent' : 'warning';

  // `outDir` is wiped: never let a typo in --out delete the project, one of its parents or any non-build directory.
  const fromOutToRoot = path.relative(outDir, root);
  if (fromOutToRoot === '' || !fromOutToRoot.startsWith('..')) {
    throw new Error(`build: refusing to use ${outDir} as output directory (it contains the project root)`);
  }
  await assertWipeable(outDir, 'output directory');
  if (copyTo !== null) await assertWipeable(copyTo, 'embed directory');

  const entries = await discoverEntries(root);
  const template = await readFile(path.join(root, 'index.html'), 'utf8');
  const unknown = unknownPlaceholders(template);
  if (unknown.length > 0) throw new Error(`build: index.html uses unknown placeholders: ${unknown.join(', ')}`);
  const structure = templateStructureError(template);
  if (structure !== null) throw new Error(`build: index.html template error: ${structure}`);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  // Claim the directory right away: a build that fails midway must not lock the next run out (see assertWipeable).
  await writeFile(path.join(outDir, BUILD_MARKER), `${JSON.stringify({ version: 1, entries: {} })}\n`);
  const publicDir = path.join(root, 'public');
  if (existsSync(publicDir)) await cp(publicDir, outDir, { recursive: true });
  await copyVbgRuntime(root, outDir);

  /** @type {import('esbuild').BuildOptions} */
  const base = {
    ...commonOptions(root),
    outdir: outDir,
    minify: true,
    sourcemap: false,
    logLevel,
    define: { 'process.env.NODE_ENV': '"production"' },
  };

  /** logical name -> { js, css? } (urls) */
  /** @type {Record<string, { js: string, css?: string }>} */
  const manifest = {};
  /** @param {import('esbuild').Metafile} meta @param {Record<string, string>} byKey */
  const record = (meta, byKey) => {
    const keyByInput = new Map(Object.entries(byKey).map(([k, v]) => [v, k]));
    for (const [output, info] of Object.entries(meta.outputs)) {
      const key = info.entryPoint === undefined ? undefined : keyByInput.get(info.entryPoint);
      if (key === undefined || !output.endsWith('.js')) continue;
      const url = (/** @type {string} */ o) => `/${path.relative(outDir, path.resolve(root, o)).split(path.sep).join('/')}`;
      manifest[key] = info.cssBundle === undefined ? { js: url(output) } : { js: url(output), css: url(info.cssBundle) };
    }
  };

  const app = await esbuild({
    ...base,
    entryPoints: { app: entries.app },
    format: 'esm',
    splitting: true,
    entryNames: 'assets/[name]-[hash]',
    chunkNames: 'assets/chunks/[name]-[hash]',
    assetNames: 'assets/media/[name]-[hash]',
  });
  record(metafileOf(app), { app: entries.app });
  /** @type {import('esbuild').Metafile[]} */
  const metafiles = [metafileOf(app)];

  if (Object.keys(entries.workers).length > 0) {
    const workers = await esbuild({
      ...base,
      entryPoints: entries.workers,
      format: 'iife',
      entryNames: 'assets/workers/[dir]/[name]-[hash]',
      assetNames: 'assets/media/[name]-[hash]',
    });
    record(metafileOf(workers), entries.workers);
    metafiles.push(metafileOf(workers));
  }

  if (Object.keys(entries.embed).length > 0) {
    const embed = await esbuild({
      ...base,
      entryPoints: entries.embed,
      format: 'iife',
      entryNames: '[dir]/[name]',
      assetNames: 'assets/media/[name]-[hash]',
    });
    record(metafileOf(embed), entries.embed);
    metafiles.push(metafileOf(embed));
  }

  const appEntry = manifest['app'];
  if (appEntry === undefined) throw new Error('build: SPA entry missing from esbuild metafile');
  const html = renderIndexHtml(template, {
    tokens: existsSync(path.join(publicDir, 'tokens.css')),
    css: appEntry.css === undefined ? [] : [appEntry.css],
    js: [appEntry.js],
  });
  await writeFile(path.join(outDir, 'index.html'), html);

  const sorted = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(path.join(outDir, 'asset-manifest.json'), `${JSON.stringify({ version: 1, entries: sorted }, null, 2)}\n`);

  // the wasm runtime of the virtual background is copied, not bundled: its package is named explicitly
  await writeThirdPartyNotices({ root, outDir, metafiles, extraPackages: existsSync(path.join(publicDir, 'vbg')) ? ['@mediapipe/tasks-vision'] : [] });

  await precompress(outDir);
  if (copyTo !== null) await copyToEmbedDir(outDir, copyTo);
  return sorted;
}

/**
 * sha256 of every file of a directory, keyed by relative path: used to prove build determinism.
 * @param {string} dir
 * @returns {Promise<Record<string, string>>}
 */
export async function hashTree(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const rel of await listFiles(dir)) {
    out[rel] = createHash('sha256').update(await readFile(path.join(dir, rel))).digest('hex');
  }
  return out;
}

/**
 * Manifest of the development build: same shape as production, unhashed names, so that worker and worklet loaders
 * work under `yarn dev` too. Rewritten after every rebuild.
 * @param {Entries} entries @param {string} outDir
 * @returns {Promise<Record<string, { js: string, css?: string }>>}
 */
export async function devManifest(entries, outDir) {
  /** @type {Record<string, { js: string, css?: string }>} */
  const manifest = {
    app: existsSync(path.join(outDir, 'assets/app.css')) ? { js: '/assets/app.js', css: '/assets/app.css' } : { js: '/assets/app.js' },
  };
  for (const key of Object.keys(entries.workers)) manifest[key] = { js: `/assets/workers/${key}.js` };
  for (const key of Object.keys(entries.embed)) manifest[key] = { js: `/${key}.js` };
  return Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Start the esbuild watchers of the development build (unhashed names, inline sourcemaps).
 * @param {{ root?: string, outDir?: string, logLevel?: import('esbuild').LogLevel }} [options]
 */
export async function createDevBuild(options = {}) {
  const root = options.root ?? ROOT;
  const outDir = options.outDir ?? path.join(root, 'node_modules', '.cache', 'aedes-dev');
  const entries = await discoverEntries(root);
  await assertWipeable(outDir, 'dev output directory');
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, BUILD_MARKER), `${JSON.stringify({ version: 1, entries: {} })}\n`);
  await copyVbgRuntime(root, outDir);

  /** @type {import('esbuild').Plugin} */
  const manifestPlugin = {
    name: 'aedes-dev-manifest',
    setup(b) {
      b.onEnd(async (result) => {
        if (result.errors.length > 0) return;
        const body = { version: 1, entries: await devManifest(entries, outDir) };
        await writeFile(path.join(outDir, BUILD_MARKER), `${JSON.stringify(body, null, 2)}\n`);
      });
    },
  };

  /** @type {import('esbuild').BuildOptions} */
  const base = {
    ...commonOptions(root),
    outdir: outDir,
    minify: false,
    sourcemap: 'inline',
    logLevel: options.logLevel ?? 'info',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [manifestPlugin],
  };
  /** @type {import('esbuild').BuildContext[]} */
  const contexts = [
    await esbuildContext({ ...base, entryPoints: { app: entries.app }, format: 'esm', splitting: true, entryNames: 'assets/[name]', chunkNames: 'assets/chunks/[name]-[hash]', assetNames: 'assets/media/[name]-[hash]' }),
  ];
  if (Object.keys(entries.workers).length > 0) {
    contexts.push(await esbuildContext({ ...base, entryPoints: entries.workers, format: 'iife', entryNames: 'assets/workers/[dir]/[name]' }));
  }
  if (Object.keys(entries.embed).length > 0) {
    contexts.push(await esbuildContext({ ...base, entryPoints: entries.embed, format: 'iife', entryNames: '[dir]/[name]' }));
  }
  for (const ctx of contexts) await ctx.watch();
  return {
    outDir,
    entries,
    stop: async () => {
      await Promise.all(contexts.map((c) => c.dispose()));
    },
  };
}

/**
 * Development: esbuild watch behind the proxying dev server.
 * @param {{ root?: string, port?: string | number }} [options]
 */
export async function dev(options = {}) {
  const root = options.root ?? ROOT;
  const port = Number(options.port ?? process.env['AEDES_DEV_PORT'] ?? 5173);
  const backend = process.env['AEDES_DEV_BACKEND'] ?? '127.0.0.1:3000';
  const [backendHost = '127.0.0.1', backendPort = '3000'] = backend.split(':');
  const devBuild = await createDevBuild({ root });
  const { outDir } = devBuild;

  const publicDir = path.join(root, 'public');
  const server = createDevServer({
    staticDirs: [outDir, publicDir],
    backend: { host: backendHost, port: Number(backendPort) },
    checkBackend: process.env['AEDES_DEV_SKIP_BACKEND_CHECK'] !== '1',
    renderIndex: async () => {
      const template = await readFile(path.join(root, 'index.html'), 'utf8');
      const html = renderIndexHtml(template, {
        tokens: existsSync(path.join(publicDir, 'tokens.css')),
        css: existsSync(path.join(outDir, 'assets/app.css')) ? ['/assets/app.css'] : [],
        js: ['/assets/app.js'],
      });
      return fillDevPlaceholders(html);
    },
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
  console.log(`aedes dev: http://127.0.0.1:${port}  (backend ${backend}; routing rules: tools/devRoutes.mjs)`);

  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await devBuild.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      port: { type: 'string' },
      'no-copy': { type: 'boolean', default: false },
    },
  });
  const command = positionals[0] ?? 'build';
  if (command === 'dev') {
    await dev(values.port === undefined ? {} : { port: values.port });
    return;
  }
  if (command !== 'build') throw new Error(`unknown command "${command}" (expected build | dev)`);

  const manifest = await build({
    ...(values.out === undefined ? {} : { outDir: path.resolve(values.out) }),
    ...(values['no-copy'] ? { copyTo: null } : {}),
  });
  const outDir = values.out === undefined ? path.join(ROOT, 'dist') : path.resolve(values.out);
  const total = (await Promise.all((await listFiles(outDir)).map(async (f) => (await stat(path.join(outDir, f))).size))).reduce((a, b) => a + b, 0);
  console.log(`aedes build: ${Object.keys(manifest).length} entries, ${(total / 1024).toFixed(0)} KiB (incl. precompressed) -> ${outDir}`);
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(async (err) => {
    if (err !== null && typeof err === 'object' && 'errors' in err && Array.isArray(err.errors)) {
      for (const line of await formatMessages(err.errors, { kind: 'error', color: false })) console.error(line);
    } else {
      console.error(err instanceof Error ? err.message : err);
    }
    process.exit(1);
  });
}

// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { build as esbuild } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';

import { build, discoverEntries } from '../build.mjs';
import { PDF_WORKER_KEY } from '../src/features/whiteboard/pdf';

/**
 * P5-T06 weight and CSP guard, with the options of `build.mjs` (splitting, ESM, minify): Fabric and pdf.js are not in the code
 * that loads with the app, they sit in chunks reached through `import()`; the pdf.js parser worker is an entry of its own,
 * served from the bundle (no CDN: the CSP is `script-src 'self'`); and no chunk needs `unsafe-eval`.
 */
const root = path.resolve(import.meta.dirname, '..');
const made: string[] = [];
afterAll(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true });
});

// strings that only the libraries contain (not this feature's own code, which names a few of their API members)
const FABRIC_MARK = 'canvas-container';
const PDFJS_MARK = 'No "GlobalWorkerOptions.workerSrc" specified';
const EVAL = /new Function\(|[^\w.$]eval\(/;

async function bundle(entry: string): Promise<{ file: string; text: string }[]> {
  const out = await mkdtemp(path.join(os.tmpdir(), 'aedes-wb-bundle-'));
  made.push(out);
  await esbuild({
    entryPoints: { entry: path.join(root, entry) },
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    outdir: out,
    chunkNames: 'chunks/[name]-[hash]',
    nodePaths: [path.join(root, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
    jsx: 'automatic',
    loader: { '.css': 'css' },
    logLevel: 'silent',
  });
  const files = [path.join(out, 'entry.js'), ...(await readdir(path.join(out, 'chunks'))).filter((f) => f.endsWith('.js')).map((f) => path.join(out, 'chunks', f))];
  return Promise.all(files.map(async (file) => ({ file, text: await readFile(file, 'utf8') })));
}

describe('whiteboard bundle', () => {
  it('the panel entry carries neither Fabric nor pdf.js: each loads through its own import() chunk', async () => {
    const files = await bundle('src/features/whiteboard/index.ts');
    const entry = files.find((f) => f.file.endsWith('entry.js'));
    expect(entry?.text.length).toBeLessThan(5_000);
    const fabric = files.filter((f) => f.text.includes(FABRIC_MARK));
    const pdfjs = files.filter((f) => f.text.includes(PDFJS_MARK));
    expect(fabric).toHaveLength(1);
    expect(pdfjs).toHaveLength(1);
    expect(fabric[0]?.file).not.toBe(pdfjs[0]?.file);
    expect(fabric[0]?.file).not.toBe(entry?.file);
    // nothing else (the panel's own chunk, the shared ones) holds a library: they stay out of what loads first
    for (const f of files) {
      if (f === fabric[0] || f === pdfjs[0]) continue;
      expect(f.text, f.file).not.toContain(FABRIC_MARK);
      expect(f.text, f.file).not.toContain(PDFJS_MARK);
    }
    // the entry reaches the panel only through import()
    expect(entry?.text).toMatch(/import\("\.\/chunks\/Whiteboard-/);
  });

  it('no chunk of the board needs eval or new Function (CSP: script-src self)', async () => {
    const files = await bundle('src/features/whiteboard/index.ts');
    for (const f of files) expect(f.text, f.file).not.toMatch(EVAL);
  });

  it('the app services do not pull the board in (the room mounts it through the lazy panel)', async () => {
    const files = await bundle('src/app/services.ts');
    for (const f of files) {
      expect(f.text, f.file).not.toContain(FABRIC_MARK);
      expect(f.text, f.file).not.toContain(PDFJS_MARK);
    }
  });
});

describe('pdf.js worker in a real build', () => {
  it('is discovered as an entry under the key the loader looks up in the manifest', async () => {
    const entries = await discoverEntries(root);
    expect(entries.workers[PDF_WORKER_KEY]).toBe('src/features/whiteboard/pdf.worker.ts');
  });

  it('a real build serves it from /assets/workers with a content hash, runs the pdf.js worker code, and keeps Fabric and pdf.js out of the app entry', { timeout: 120_000 }, async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'aedes-wb-build-'));
    made.push(out);
    const manifest = (await build({ root, outDir: out, copyTo: null, silent: true })) as Record<string, { js: string }>;
    const worker = manifest[PDF_WORKER_KEY];
    expect(worker?.js).toMatch(/^\/assets\/workers\/features\/whiteboard\/pdf\.worker-[A-Za-z0-9]+\.js$/);
    const file = path.join(out, worker?.js ?? '');
    expect(existsSync(file)).toBe(true);
    const text = await readFile(file, 'utf8');
    expect(text).toContain('WorkerMessageHandler');
    expect(text).not.toMatch(EVAL);
    expect((await stat(file)).size).toBeGreaterThan(500_000);
    const app = await readFile(path.join(out, manifest['app']?.js ?? ''), 'utf8');
    expect(app).not.toContain(FABRIC_MARK);
    expect(app).not.toContain(PDFJS_MARK);
    const written = JSON.parse(await readFile(path.join(out, 'asset-manifest.json'), 'utf8')) as { entries: Record<string, { js: string }> };
    expect(written.entries[PDF_WORKER_KEY]?.js).toBe(worker?.js);
  });
});

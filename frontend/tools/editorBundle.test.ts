// @vitest-environment node
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * P5-T07 weight and CSP guard, with the options of `build.mjs` (splitting, ESM, minify): Yjs and TipTap/ProseMirror
 * are not in the code that loads with the app, they sit in chunks reached through `import()`, and no chunk needs
 * `unsafe-eval` (the CSP is `script-src 'self' 'wasm-unsafe-eval'`).
 */
const root = path.resolve(import.meta.dirname, '..');
const made: string[] = [];
afterAll(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true });
});

async function bundle(entry: string): Promise<{ file: string; text: string }[]> {
  const out = await mkdtemp(path.join(os.tmpdir(), 'aedes-editor-bundle-'));
  made.push(out);
  const dir = path.join(out, path.basename(entry, path.extname(entry)));
  await build({
    entryPoints: { entry: path.join(root, entry) },
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    outdir: dir,
    chunkNames: 'chunks/[name]-[hash]',
    nodePaths: [path.join(root, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
    jsx: 'automatic',
    logLevel: 'silent',
  });
  const files = [path.join(dir, 'entry.js'), ...(await readdir(path.join(dir, 'chunks'))).map((f) => path.join(dir, 'chunks', f))].filter((f) => f.endsWith('.js'));
  return Promise.all(files.map(async (file) => ({ file, text: await readFile(file, 'utf8') })));
}

describe('editor bundle', () => {
  it('the panel entry carries no TipTap/ProseMirror: they load through import()', async () => {
    const files = await bundle('src/features/editor/index.ts');
    const entry = files.find((f) => f.file.endsWith('entry.js'));
    expect(entry).toBeDefined();
    expect(entry?.text.length).toBeLessThan(40_000);
    expect(entry?.text).not.toMatch(/ProseMirror|prosemirror/);
    const lazy = files.filter((f) => /ProseMirror|prosemirror/.test(f.text));
    expect(lazy.length).toBeGreaterThan(0);
    for (const f of files) expect(f.text, f.file).not.toMatch(/new Function\(|[^\w.$]eval\(/);
  });

  it('the app services load Yjs on demand only', async () => {
    const files = await bundle('src/app/services.ts');
    const entry = files.find((f) => f.file.endsWith('entry.js'));
    expect(entry?.text).not.toMatch(/Y\.Doc|YXmlFragment|applyUpdate|encodeStateAsUpdate/);
    const sessionChunk = files.find((f) => f.file.includes('EditorSession'));
    expect(sessionChunk).toBeDefined();
  });
});

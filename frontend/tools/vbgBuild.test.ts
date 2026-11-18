import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { copyVbgRuntime, discoverEntries, VBG_RUNTIME_FILES } from '../build.mjs';
import { VBG_WORKER_KEY } from '../src/core/media/vbg/browser';

const ROOT = path.resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'aedes-vbg-build-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

describe('virtual background assets in the build', () => {
  it('the worker entry is discovered under the key the runtime looks up in asset-manifest.json', async () => {
    const entries = await discoverEntries(ROOT);
    expect(entries.workers[VBG_WORKER_KEY]).toBe('src/core/media/vbg/vbg.worker.ts');
  });

  it('copies the wasm runtime from the installed package to /vbg/wasm (self-hosted, no CDN)', async () => {
    const out = path.join(scratch, 'real');
    await copyVbgRuntime(ROOT, out);
    for (const name of VBG_RUNTIME_FILES) expect(statSync(path.join(out, 'vbg', 'wasm', name)).size).toBeGreaterThan(100_000);
    expect(VBG_RUNTIME_FILES).toEqual(['vision_wasm_internal.js', 'vision_wasm_internal.wasm']);
  });

  it('the model sits in public/ (copied verbatim, stable name: served no-cache, not under /assets)', () => {
    expect(statSync(path.join(ROOT, 'public', 'vbg', 'selfie_segmenter.tflite')).size).toBeGreaterThan(100_000);
  });

  it('a project without public/vbg (fixtures) needs no runtime and gets none', async () => {
    const root = path.join(scratch, 'fixture');
    const out = path.join(scratch, 'fixture-out');
    await copyVbgRuntime(root, out);
    expect(existsSync(path.join(out, 'vbg'))).toBe(false);
  });
});

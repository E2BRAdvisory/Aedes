// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { build } from '../../../../build.mjs';
import { workletUrlFromManifest } from './NoiseSuppressor';

const BUILD_TIMEOUT_MS = 60_000;

describe('RNNoise assets in a real build', () => {
  it('the runtime manifest lookup, applied to dist/asset-manifest.json, returns a worklet file that exists, next to rnnoise.wasm', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'aedes-p5t17-'));
    try {
      await build({ outDir: out, copyTo: null, silent: true });
      const manifest: unknown = JSON.parse(await readFile(path.join(out, 'asset-manifest.json'), 'utf8'));
      const url = workletUrlFromManifest(manifest);
      expect(existsSync(path.join(out, url)), url).toBe(true);
      expect(existsSync(path.join(out, 'rnnoise.wasm'))).toBe(true);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
    // a real esbuild run (app, workers, worklets, precompression): under a full parallel suite on a busy CI runner it takes several times
    // its idle duration, so the limit is generous on purpose: a hang, not a slow machine, is what it must catch
  }, BUILD_TIMEOUT_MS);
});

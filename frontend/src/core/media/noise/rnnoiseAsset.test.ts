import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { decodeEmbeddedWasm, packageWasm } from '../../../../scripts/extract-rnnoise-wasm.mjs';

const ROOT = process.cwd(); // vitest runs with the frontend directory as cwd (`yarn --cwd`)
const wasm = readFileSync(path.join(ROOT, 'public/rnnoise.wasm'));
const provenance = readFileSync(path.join(ROOT, 'public/rnnoise.wasm.provenance.txt'), 'utf8');

describe('public/rnnoise.wasm', () => {
  it('matches the SHA-256 and the package version recorded in the provenance file', () => {
    const sha = createHash('sha256').update(wasm).digest('hex');
    expect(provenance).toContain(sha);
    expect(provenance).toContain(`${String(wasm.length)} bytes`);
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    const pinned = pkg.devDependencies['@shiguredo/rnnoise-wasm'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/); // exact version, no range
    expect(provenance).toContain(`@shiguredo/rnnoise-wasm@${String(pinned)}`);
  });

  it('ships the licence texts next to it', () => {
    expect(provenance).toContain('Apache-2.0');
    expect(provenance).toContain('BSD-3-Clause');
    expect(existsSync(path.join(ROOT, 'public/LICENSE-rnnoise-wasm-apache-2.0.txt'))).toBe(true);
    // BSD-3-Clause: binary redistribution must reproduce the notice. Exact COPYING of xiph/rnnoise at the commit the package builds.
    const bsd = readFileSync(path.join(ROOT, 'public/LICENSE-rnnoise-bsd-3-clause.txt'));
    expect(createHash('sha256').update(bsd).digest('hex')).toBe('45d37ca1cdb278c088e1aa85e0e65ca3a534ed86a28dcc96ca16810248a61d35');
    expect(bsd.toString('utf8')).toContain('Redistributions in binary form must reproduce the above copyright');
    expect(provenance).toContain('LICENSE-rnnoise-bsd-3-clause.txt');
    const rt = readFileSync(path.join(ROOT, 'public/LICENSE-emscripten-runtime.txt'));
    const rtSha = createHash('sha256').update(rt).digest('hex');
    expect(rtSha).toBe('b50cd0370e59a09eda56d83745dacff513791aa7bdbc051259ffc961ea4d498e');
    expect(provenance).toContain(rtSha);
    for (const sha of ['620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86', 'f9bc4423732350eb0b3f7ed7e91d530298476f8fec0c6c427a1c04ade22655af']) expect(provenance).toContain(sha);
    expect(rt.toString('utf8')).toContain('University of Illinois');
    expect(rt.toString('utf8')).toContain('musl as a whole is licensed under the following standard MIT license');
    expect(provenance).toContain('318dfdecdc2ddf3b33fe01a89ed8273ba0374ddc/build-rnnoise.sh');
    expect(provenance).toContain('70f1d256acd4b34a572f999a05c87bf00b67730d');
  });

  it('is exactly what the pinned package contains (skipped when node_modules is absent)', async () => {
    if (!existsSync(path.join(ROOT, 'node_modules/@shiguredo/rnnoise-wasm/dist/rnnoise.js'))) return;
    const fromPackage = await packageWasm(ROOT);
    expect(fromPackage.equals(wasm)).toBe(true);
  });

  it('is a valid module whose imports are the three stubs the worklet supplies and which exports the documented ABI', () => {
    const mod = new WebAssembly.Module(wasm);
    expect(WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`).sort()).toEqual([
      'env.__assert_fail',
      'env.emscripten_resize_heap',
      'wasi_snapshot_preview1.fd_write',
    ]);
    const exported = WebAssembly.Module.exports(mod).map((e) => e.name);
    for (const name of ['memory', 'malloc', 'free', 'rnnoise_get_frame_size', 'rnnoise_create', 'rnnoise_process_frame', 'rnnoise_destroy']) expect(exported).toContain(name);
  });

  it('the extractor refuses sources without exactly one embedded module', () => {
    expect(() => decodeEmbeddedWasm('no module here')).toThrow(/exactly one/);
    expect(() => decodeEmbeddedWasm('"AGFzbQ"')).toThrow(/not a wasm module|exactly one/);
  });
});

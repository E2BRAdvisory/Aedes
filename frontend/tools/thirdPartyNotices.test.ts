// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Metafile } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bundledPackageDirs, NOTICES_FILE, packageDirOf, readPackageNotice, renderNotices, writeThirdPartyNotices } from './thirdPartyNotices.mjs';

let root: string;

async function put(rel: string, content: string): Promise<void> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

const meta = (inputs: Record<string, number>): Metafile => ({
  inputs: {},
  outputs: { 'dist/a.js': { bytes: 1, inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { bytesInOutput: v }])), imports: [], exports: [] } },
});

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'aedes-notices-'));
  await put('node_modules/alpha/package.json', JSON.stringify({ name: 'alpha', version: '1.2.3', license: 'MIT', repository: { url: 'git+https://example.org/alpha.git' } }));
  await put('node_modules/alpha/LICENSE', 'MIT License\r\n\r\nCopyright (c) Alpha authors\r\n');
  await put('node_modules/alpha/dist/index.js', 'x');
  await put('node_modules/@scope/beta/package.json', JSON.stringify({ name: '@scope/beta', version: '0.4.0', license: 'Apache-2.0', homepage: 'https://beta.example.org' }));
  await put('node_modules/@scope/beta/LICENSE.md', 'Apache License text');
  await put('node_modules/@scope/beta/NOTICE', 'Beta notice');
  await put('node_modules/gamma/package.json', JSON.stringify({ name: 'gamma', version: '9.0.0', author: { name: 'Gamma Author' }, licenses: [{ type: 'BSD-3-Clause' }, { type: 'MIT' }] }));
  await put('node_modules/unused/package.json', JSON.stringify({ name: 'unused', version: '1.0.0', license: 'MIT' }));
  await put('node_modules/nested/package.json', JSON.stringify({ name: 'nested', version: '1.0.0', license: 'ISC' }));
  await put('node_modules/nested/node_modules/alpha/package.json', JSON.stringify({ name: 'alpha', version: '0.9.0', license: 'MIT' }));
  await put('node_modules/huge/package.json', JSON.stringify({ name: 'huge', version: '1.0.0', license: 'MIT' }));
  await put('node_modules/huge/LICENSE', 'x'.repeat(200 * 1024));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('packageDirOf', () => {
  it('finds the package of an input, scoped or not, nested installs by their innermost directory', () => {
    expect(packageDirOf('node_modules/react/index.js')).toBe('node_modules/react');
    expect(packageDirOf('node_modules/@tiptap/core/dist/index.js')).toBe('node_modules/@tiptap/core');
    expect(packageDirOf('node_modules/a/node_modules/b/x.js')).toBe('node_modules/a/node_modules/b');
    expect(packageDirOf('../node_modules/z/x.js')).toBe('../node_modules/z');
    expect(packageDirOf('node_modules\\win\\x.js')).toBe('node_modules/win');
  });

  it('own sources, odd paths and bare node_modules are not packages', () => {
    expect(packageDirOf('src/main.tsx')).toBeNull();
    expect(packageDirOf('node_modules/')).toBeNull();
    expect(packageDirOf('node_modules/.bin/x')).toBeNull();
    expect(packageDirOf('node_modules/@scope')).toBeNull();
  });
});

describe('bundledPackageDirs', () => {
  it('lists only packages that put bytes in an output, across metafiles, sorted and unique', () => {
    const dirs = bundledPackageDirs([
      meta({ 'node_modules/alpha/dist/index.js': 10, 'node_modules/unused/index.js': 0, 'src/main.tsx': 5 }),
      meta({ 'node_modules/alpha/other.js': 3, 'node_modules/@scope/beta/index.js': 1 }),
    ]);
    expect(dirs).toEqual(['node_modules/@scope/beta', 'node_modules/alpha']);
  });
});

describe('readPackageNotice', () => {
  it('reads name, version, licence, source and every licence file (CRLF normalised)', async () => {
    const alpha = await readPackageNotice(path.join(root, 'node_modules/alpha'));
    expect(alpha).toEqual({
      name: 'alpha',
      version: '1.2.3',
      license: 'MIT',
      homepage: 'git+https://example.org/alpha.git',
      author: '',
      texts: [{ file: 'LICENSE', text: 'MIT License\n\nCopyright (c) Alpha authors' }],
    });
    const beta = await readPackageNotice(path.join(root, 'node_modules/@scope/beta'));
    expect(beta?.texts.map((t) => t.file)).toEqual(['LICENSE.md', 'NOTICE']);
  });

  it('accepts the legacy licenses array, ignores a licence file that is too big and a missing package.json', async () => {
    expect((await readPackageNotice(path.join(root, 'node_modules/gamma')))?.license).toBe('BSD-3-Clause OR MIT');
    expect((await readPackageNotice(path.join(root, 'node_modules/huge')))?.texts).toEqual([]);
    expect(await readPackageNotice(path.join(root, 'node_modules/nope'))).toBeNull();
  });
});

describe('renderNotices', () => {
  it('is sorted, complete and identical for the same input', async () => {
    const a = await readPackageNotice(path.join(root, 'node_modules/alpha'));
    const b = await readPackageNotice(path.join(root, 'node_modules/@scope/beta'));
    const g = await readPackageNotice(path.join(root, 'node_modules/gamma'));
    if (a === null || b === null || g === null) throw new Error('fixture');
    const text = renderNotices([g, a, b]);
    expect(text).toBe(renderNotices([b, g, a]));
    expect(text.indexOf('@scope/beta 0.4.0')).toBeLessThan(text.indexOf('alpha 1.2.3'));
    expect(text.indexOf('alpha 1.2.3')).toBeLessThan(text.indexOf('gamma 9.0.0'));
    expect(text).toContain('Licence: MIT');
    expect(text).toContain('Copyright (c) Alpha authors');
    expect(text).toContain('Apache License text');
    expect(text).toContain('Beta notice');
    expect(text).toContain('Packages: 3');
    expect(text).toContain('the package ships no licence file');
    expect(text).toContain('Author: Gamma Author');
    expect(renderNotices([{ name: 'z', version: '1', license: 'MIT', homepage: '', author: '', texts: [] }])).toContain('https://spdx.org/licenses/MIT.html');
    expect(renderNotices([{ name: 'z', version: '1', license: 'MIT OR GPL-2.0', homepage: '', author: '', texts: [] }])).not.toContain('spdx.org');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/); // no timestamp: the build is deterministic
  });
});

describe('writeThirdPartyNotices', () => {
  it('writes the file with the bundled packages and the explicitly named extra ones, both versions of a nested package', async () => {
    const out = path.join(root, 'out');
    await mkdir(out, { recursive: true });
    const list = await writeThirdPartyNotices({
      root,
      outDir: out,
      metafiles: [meta({ 'node_modules/alpha/dist/index.js': 1, 'node_modules/nested/node_modules/alpha/i.js': 1, 'node_modules/nested/i.js': 1 })],
      extraPackages: ['gamma', 'not-installed'],
    });
    expect(list.map((n) => `${n.name}@${n.version}`).sort()).toEqual(['alpha@0.9.0', 'alpha@1.2.3', 'gamma@9.0.0', 'nested@1.0.0']);
    const text = await readFile(path.join(out, NOTICES_FILE), 'utf8');
    expect(text).toContain('alpha 0.9.0');
    expect(text).toContain('alpha 1.2.3');
    expect(text).not.toContain('unused 1.0.0');
  });

  it('a project with no npm package still gets a (header only) file', async () => {
    const out = path.join(root, 'out-empty');
    await mkdir(out, { recursive: true });
    await writeThirdPartyNotices({ root, outDir: out, metafiles: [meta({ 'src/main.tsx': 4 })] });
    expect(await readFile(path.join(out, NOTICES_FILE), 'utf8')).toContain('Packages: 0');
  });
});

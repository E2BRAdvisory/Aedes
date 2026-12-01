// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Structural guards over the sources of the feature (tests excluded): what must never be here, and where the heavy
 * libraries may be named. A mutation that adds a forbidden call fails these.
 */
const dir = import.meta.dirname;
function sources(d: string): { file: string; text: string }[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) return sources(p);
    if (!/\.(ts|tsx|css)$/.test(e.name) || /\.test\.|testing\.ts$/.test(e.name)) return [];
    return [{ file: path.relative(dir, p), text: readFileSync(p, 'utf8') }];
  });
}
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const all = sources(dir).map((f) => ({ ...f, text: f.file.endsWith('.css') ? f.text : code(f.text) }));

describe('feature sources', () => {
  it('never evaluates, parses remote SVG, writes markup or opens a window with remote content', () => {
    const forbidden = [/\beval\(/, /new Function\(/, /loadSVGFromString/, /loadSVGFromURL/, /\bloadSVG/, /innerHTML/, /dangerouslySetInnerHTML/, /document\.write/, /insertAdjacentHTML/, /\bwindow\.open\(/];
    for (const { file, text } of all) for (const re of forbidden) expect(text, `${file} ${String(re)}`).not.toMatch(re);
  });

  it('Fabric is named in one module, by dynamic import only; pdf.js in two (the loader and its worker)', () => {
    const fabric = all.filter((f) => /from 'fabric'|import\('fabric'\)|require\('fabric'\)/.test(f.text));
    expect(fabric.map((f) => f.file)).toEqual(['loadFabric.ts']);
    expect(fabric[0]?.text).toContain("import('fabric')");
    expect(fabric[0]?.text).not.toMatch(/from 'fabric'/);
    const pdf = all.filter((f) => /pdfjs-dist/.test(f.text)).map((f) => f.file).sort();
    expect(pdf).toEqual(['pdf.ts', 'pdf.worker.ts']);
    expect(all.find((f) => f.file === 'pdf.ts')?.text).toContain("import('pdfjs-dist/legacy/build/pdf.mjs')");
  });

  it('no network or browser-media primitive is used by the board code (the model and the facade own the transport)', () => {
    for (const { file, text } of all) {
      if (file === 'images.ts' || file === 'pdf.ts') continue; // `fetch` of a blob: URL; of /asset-manifest.json (same origin)
      expect(text, file).not.toMatch(/\bfetch\(/);
      expect(text, file).not.toMatch(/new WebSocket|RTCPeerConnection|getUserMedia|XMLHttpRequest/);
    }
    const images = all.find((f) => f.file === 'images.ts')?.text ?? '';
    expect([...images.matchAll(/\bfetch\(([^)]*)\)/g)].map((m) => m[1])).toEqual(['url']);
    const pdf = all.find((f) => f.file === 'pdf.ts')?.text ?? '';
    expect([...pdf.matchAll(/\bfetch\(([^)]*)\)/g)].map((m) => m[1])).toEqual(['...a']);
    expect(pdf).toContain("fetchFn('/asset-manifest.json'");
  });

  it('the board stylesheet has no raw colour or radius (tokens only: the drawing colours arrive as custom properties)', () => {
    const css = all.find((f) => f.file === 'whiteboard.css')?.text ?? '';
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/);
    expect(css).not.toMatch(/border-radius:\s*\d/);
  });

  it('components never touch Fabric objects, the canvas element API or the clipboard: they go through the controller', () => {
    for (const { file, text } of all.filter((f) => f.file.endsWith('.tsx') && f.file !== 'Canvas.tsx')) {
      expect(text, file).not.toMatch(/getContext\(|toDataURL\(|fabric\./);
    }
  });
});

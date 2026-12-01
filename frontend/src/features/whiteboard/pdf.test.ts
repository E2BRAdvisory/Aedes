import { describe, expect, it, vi } from 'vitest';

import { PDF_FILE_MAX_BYTES, PDF_MAX_PAGES } from './constants';
import { checkPdfFile, createPdfLoader, isPdfFile, PDF_WORKER_KEY, resolvePdfWorkerUrl, type PdfEnv } from './pdf';

describe('PDF input checks', () => {
  it('accepts a PDF by type or, with no type, by extension; refuses other types and files over the cap', () => {
    expect(checkPdfFile({ type: 'application/pdf', name: 'a.pdf', size: 10 })).toBeNull();
    expect(checkPdfFile({ type: '', name: 'A.PDF', size: 10 })).toBeNull();
    expect(checkPdfFile({ type: 'image/png', name: 'a.png', size: 10 })).toBe('type');
    expect(checkPdfFile({ type: 'application/pdf', name: 'a.pdf', size: PDF_FILE_MAX_BYTES + 1 })).toBe('size');
    expect(isPdfFile({ type: 'application/pdf', name: 'x' })).toBe(true);
    expect(isPdfFile({ type: 'image/png', name: 'x.pdf' })).toBe(false);
  });
});

describe('the worker URL comes from the bundle manifest', () => {
  const manifest = (js: unknown): typeof fetch => (() => Promise.resolve({ ok: true, json: () => Promise.resolve({ version: 1, entries: { [PDF_WORKER_KEY]: { js } } }) })) as unknown as typeof fetch;

  it('returns a same-origin path to a .js file', async () => {
    expect(await resolvePdfWorkerUrl(manifest('/assets/workers/features/whiteboard/pdf.worker-ABC123.js'))).toBe('/assets/workers/features/whiteboard/pdf.worker-ABC123.js');
  });

  it('rejects everything else: another origin, a protocol-relative URL, a path with .., a missing entry, a failed fetch', async () => {
    for (const bad of ['https://cdn.example.com/pdf.worker.js', '//cdn.example.com/x.js', '/assets/../x.js', '/assets/x.mjs', 42, undefined]) {
      await expect(resolvePdfWorkerUrl(manifest(bad)), String(bad)).rejects.toThrow();
    }
    await expect(resolvePdfWorkerUrl((() => Promise.resolve({ ok: false })) as unknown as typeof fetch)).rejects.toThrow('manifest');
  });
});

/** A pdf.js stand-in: `pages` pages, a renderer that records which page it was asked for. */
function fakeEnv(over: { pages?: number; open?: () => Promise<never>; loadFails?: boolean } = {}) {
  const rendered: number[] = [];
  const destroyed = { task: 0 };
  const canvas = { width: 0, height: 0, getContext: () => ({ fillStyle: '', fillRect: vi.fn() }), toDataURL: () => 'data:image/jpeg;base64,PAGE' };
  const env: PdfEnv = {
    loadModule: () =>
      over.loadFails === true
        ? Promise.reject(new Error('chunk'))
        : Promise.resolve({
            GlobalWorkerOptions: { workerSrc: '' },
            getDocument: (source: Record<string, unknown>) => {
              expect(source['isEvalSupported']).toBe(false);
              expect(source['enableXfa']).toBe(false);
              expect(source['disableWorkerRendering']).toBe(true);
              return {
                promise: over.open
                  ? over.open()
                  : Promise.resolve({
                      numPages: over.pages ?? 3,
                      getPage: (n: number) => {
                        rendered.push(n);
                        return Promise.resolve({
                          getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
                          render: () => ({ promise: Promise.resolve() }),
                          cleanup: () => undefined,
                        });
                      },
                    }),
                destroy: () => { destroyed.task++; return Promise.resolve(); },
              };
            },
          }),
    workerUrl: () => Promise.resolve('/assets/workers/pdf.worker-1.js'),
    createCanvas: () => canvas as unknown as HTMLCanvasElement,
  };
  return { env, rendered, destroyed };
}

describe('the PDF loader', () => {
  it('a 100-page PDF opens as a page count; only the chosen page is drawn, and the result is a data URL within the edge limit', async () => {
    const { env, rendered } = fakeEnv({ pages: 100 });
    const opened = await createPdfLoader(env).open(new Uint8Array([1]));
    if (!opened.ok) throw new Error('open');
    expect(opened.doc.numPages).toBe(100);
    expect(rendered).toEqual([]);
    const page = await opened.doc.renderPage(42);
    expect(rendered).toEqual([42]);
    expect(page?.src).toBe('data:image/jpeg;base64,PAGE');
    expect(Math.max(page?.width ?? 0, page?.height ?? 0)).toBeLessThanOrEqual(1600);
  });

  it('destroy() ends the loading task (the document proxy has no destroy of its own)', async () => {
    const { env, destroyed } = fakeEnv({ pages: 3 });
    const opened = await createPdfLoader(env).open(new Uint8Array([1]));
    if (!opened.ok) throw new Error('open');
    await opened.doc.destroy();
    expect(destroyed.task).toBe(1);
  });

  it('refuses a page outside the document without asking pdf.js', async () => {
    const { env, rendered } = fakeEnv({ pages: 3 });
    const opened = await createPdfLoader(env).open(new Uint8Array([1]));
    if (!opened.ok) throw new Error('open');
    for (const n of [0, 4, -1, 1.5, Number.NaN]) expect(await opened.doc.renderPage(n)).toBeNull();
    expect(rendered).toEqual([]);
  });

  it('classifies failures: password, damaged file, too many pages, reader unavailable; every document it will not use is destroyed', async () => {
    const pwd = fakeEnv({ open: () => Promise.reject(Object.assign(new Error('pw'), { name: 'PasswordException' })) });
    expect(await createPdfLoader(pwd.env).open(new Uint8Array())).toEqual({ ok: false, reason: 'password' });
    expect(pwd.destroyed.task).toBe(1);
    const bad = fakeEnv({ open: () => Promise.reject(new Error('Invalid PDF')) });
    expect(await createPdfLoader(bad.env).open(new Uint8Array())).toEqual({ ok: false, reason: 'invalid' });
    const many = fakeEnv({ pages: PDF_MAX_PAGES + 1 });
    expect(await createPdfLoader(many.env).open(new Uint8Array())).toEqual({ ok: false, reason: 'too_many_pages' });
    expect(many.destroyed.task).toBe(1);
    const empty = fakeEnv({ pages: 0 });
    expect(await createPdfLoader(empty.env).open(new Uint8Array())).toEqual({ ok: false, reason: 'invalid' });
    expect(empty.destroyed.task).toBe(1);
    expect(await createPdfLoader(fakeEnv({ loadFails: true }).env).open(new Uint8Array())).toEqual({ ok: false, reason: 'unavailable' });
  });
});

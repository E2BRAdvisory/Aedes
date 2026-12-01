// @vitest-environment node
// The two entry points as the build makes them (iife, one file each): what a third-party page really loads.
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { beforeAll, describe, expect, it } from 'vitest';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const outputs: Record<string, string> = {};

beforeAll(async () => {
  const result = await build({
    absWorkingDir: FRONTEND,
    tsconfig: 'tsconfig.json',
    entryPoints: { 'iframe-api': 'src/embed/iframe-api.ts', widget: 'src/embed/widget.ts' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022', 'chrome120', 'edge120', 'firefox120', 'safari17'],
    charset: 'utf8',
    legalComments: 'none',
    write: false,
    outdir: 'out',
    logLevel: 'silent',
  });
  for (const f of result.outputFiles) outputs[f.path.split('/').pop()?.replace(/\.js$/, '') ?? ''] = f.text;
});

function pageWith(html: string): Window {
  const win = new Window({ url: 'https://host.example/page' });
  win.document.body.innerHTML = html;
  return win;
}

describe('embed bundles', () => {
  it('are two self-contained files that pull in no app code, React or store', () => {
    for (const [name, code] of Object.entries(outputs)) {
      expect(code.length, name).toBeGreaterThan(1000);
      for (const forbidden of ['zustand', 'react-dom', 'i18next', 'RTCPeerConnection', 'WebSocket', 'getUserMedia']) expect(code, `${name} contains ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('are small enough for a third-party page (budget: iframe API 16 KB, widget 48 KB, unminified)', () => {
    expect((outputs['iframe-api'] ?? '').length).toBeLessThan(16 * 1024);
    expect((outputs['widget'] ?? '').length).toBeLessThan(48 * 1024);
  });

  it('work under a strict host CSP: no eval, no Function constructor, no inline-script or document.write', () => {
    for (const [name, code] of Object.entries(outputs)) {
      expect(code, name).not.toMatch(/\beval\s*\(/);
      expect(code, name).not.toMatch(/new\s+Function\s*\(/);
      expect(code, name).not.toMatch(/document\.write/);
      expect(code, name).not.toMatch(/\.innerHTML\s*=/);
      expect(code, name).not.toMatch(/createElement\(["']script["']\)/);
    }
  });

  it('iframe-api.js defines AedesIframeApi and nothing of the widget', () => {
    const win = pageWith('');
    win.eval(outputs['iframe-api'] ?? '');
    const w = win as unknown as Record<string, unknown>;
    expect(typeof w['AedesIframeApi']).toBe('function');
    expect(w['AedesWidget']).toBeUndefined();
  });

  it('widget.js defines AedesWidget and not AedesIframeApi', () => {
    const win = pageWith('');
    win.eval(outputs['widget'] ?? '');
    const w = win as unknown as Record<string, unknown>;
    expect(typeof (w['AedesWidget'] as { create?: unknown } | undefined)?.create).toBe('function');
    expect(w['AedesIframeApi']).toBeUndefined();
  });

  it('widget.js starts the data-aedes-widget elements of the page by itself', () => {
    const win = pageWith('<div data-aedes-widget data-domain="meet.example.org" data-room="support" data-brand="false" data-position="top-left"></div>');
    win.eval(outputs['widget'] ?? '');
    const hosts = win.document.querySelectorAll('[data-aedes-widget-host]');
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.shadowRoot?.querySelector('.launcher')).not.toBeNull();
  });

  it('iframe-api.js builds the room iframe on a real page', () => {
    const win = pageWith('<div id="slot"></div>');
    win.eval(outputs['iframe-api'] ?? '');
    const Api = (win as unknown as { AedesIframeApi: new (d: string, o: Record<string, unknown>) => { iframe: { getAttribute(n: string): string | null } } }).AedesIframeApi;
    const api = new Api('meet.example.org', { room: 'standup', name: 'Ada', parentNode: win.document.getElementById('slot'), audio: false });
    expect(api.iframe.getAttribute('src')).toBe('https://meet.example.org/join/standup?name=Ada&audio=false');
    expect(api.iframe.getAttribute('allow')).toContain('camera; microphone');
  });
});

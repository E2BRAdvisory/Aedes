import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'captions.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('captions styles: brand rules', () => {
  it('use tokens only: no raw colour, no Ocra (that is the TURN relay), in the stylesheet or the sources', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    for (const f of readdirSync(here).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.') && n !== 'testing.ts')) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('Verde while the capture is on the air, Terracotta for a refusal or an error, neutral otherwise', () => {
    expect(body(".ae-captions__status[data-tone='on']")).toContain('var(--accent-primary)');
    expect(body(".ae-captions__status[data-tone='error']")).toContain('var(--accent-danger)');
    expect(body('.ae-captions__status')).toContain('var(--text-secondary)');
    expect(body('.ae-captions__error,\n.ae-captions-dialog__error')).toContain('var(--accent-danger)');
  });

  it('the box is a hairline surface with token radii; pinned it leaves the overlay and takes its own row', () => {
    expect(body('.ae-captions')).toContain('var(--radius-lg)');
    expect(body('.ae-captions')).toMatch(/border: 1px solid var\(--border-strong\)/);
    expect(body(".ae-captions[data-pinned='true']")).toContain('position: static');
    expect(body(".ae-captions[data-maximized='true']")).toContain('position: absolute');
    for (const r of rules(css)) if (/radius/.test(r.body)) expect(r.body).toMatch(/var\(--radius-(sm|md|lg|pill)\)/);
  });

  it('the tally of answers is telemetry: the mono font; an interim line is dimmer than a final one', () => {
    expect(body('.ae-captions__answers')).toContain('var(--font-mono)');
    expect(body(".ae-captions__line[data-final='false']")).toContain('var(--text-secondary)');
  });

  it('a long unbroken word from another participant wraps instead of widening the box', () => {
    expect(body('.ae-captions__text')).toContain('overflow-wrap: anywhere');
  });

  it('the room page leaves the box out of the flex rule that stretches the grid, so a pinned box keeps its own height', () => {
    const app = readFileSync(join(here, '../../app/app.css'), 'utf8');
    expect(app).toMatch(/\.ae-room__spatium > [^{]*:not\(\.ae-captions\)/);
  });
});

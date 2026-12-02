import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const raw = readFileSync(join(here, 'ai.css'), 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, ''); // the header comment explains why Ocra is absent

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('assistant styles: brand rules', () => {
  it('use tokens only: no raw colour and never Ocra (the TURN relay), in the stylesheet or in the sources', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    for (const f of readdirSync(here).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.') && n !== 'testing.ts')) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('Verde = connected / active, Terracotta = error or stop; the Limen chip is neutral (not a connection state)', () => {
    expect(body(".ae-ai__status[data-tone='ok'] .ae-ai__dot")).toContain('var(--accent-primary)');
    expect(body(".ae-ai__status[data-tone='error']")).toContain('var(--accent-danger)');
    expect(body('.ae-ai__limen')).toContain('var(--text-secondary)');
    expect(body('.ae-ai__limen')).toContain('1px solid var(--border-strong)');
    expect(body('.ae-ai__limen')).not.toMatch(/accent-/);
  });

  it('warnings use the neutral hover surface with a hairline, not a colour of a state', () => {
    const warn = body('.ae-ai__notice,\n.ae-ai__warning');
    expect(warn).toContain('var(--bg-surface-hover)');
    expect(warn).toMatch(/border: 1px solid var\(--border-strong\)/);
    expect(warn).not.toMatch(/accent-/);
  });

  it('every radius is a token and the model ids, latency and URLs are in the mono font', () => {
    for (const r of rules(css)) if (/radius/.test(r.body)) expect(r.body).toMatch(/var\(--radius-(sm|md|lg|pill)\)/);
    expect(body('.ae-ai__input--mono,\n.ae-ai__mono,\n.ae-ai__provenance')).toContain('var(--font-mono)');
  });

  it('the typing caret stops blinking with prefers-reduced-motion', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.ae-ai__caret\s*\{\s*animation: none/);
  });
});

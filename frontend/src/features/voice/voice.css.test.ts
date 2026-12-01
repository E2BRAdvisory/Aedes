import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'voice.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('voice styles: brand rules', () => {
  it('use tokens only: no raw colour, no Ocra (that is the TURN relay), in the stylesheet or the sources', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    for (const f of readdirSync(here).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.') && n !== 'testing.ts')) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('Verde Ossidiana for listening and for a command that was done, Terracotta for a failure or an error, neutral otherwise', () => {
    expect(body(".ae-voice-panel__status[data-tone='on']")).toContain('var(--accent-primary)');
    expect(body(".ae-voice-panel__status[data-tone='error']")).toContain('var(--accent-danger)');
    expect(body(".ae-voice-say__pill[data-tone='ok']")).toContain('var(--accent-primary)');
    expect(body(".ae-voice-say__pill[data-tone='failed']")).toContain('var(--accent-danger)');
    expect(body('.ae-voice-error')).toContain('var(--accent-danger)');
    expect(body('.ae-voice-panel__status')).toContain('var(--text-secondary)');
  });

  it('the banner is a hairline surface with token radii; it never takes the pointer from the video', () => {
    expect(body('.ae-voice-say__pill')).toMatch(/border: 1px solid var\(--border-strong\)/);
    expect(body('.ae-voice-say__pill')).toContain('var(--radius-pill)');
    expect(body('.ae-voice-say')).toContain('pointer-events: none');
    for (const r of rules(css)) if (/radius/.test(r.body)) expect(r.body).toMatch(/var\(--radius-(sm|md|lg|pill)\)/);
  });

  it('what the user said wraps instead of widening the banner', () => {
    expect(body('.ae-voice-say__heard')).toContain('overflow-wrap: anywhere');
  });
});

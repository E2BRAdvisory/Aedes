import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const badgeCss = readFileSync(join(here, '../limen/RecordingBadge.css'), 'utf8');
const recordingCss = readFileSync(join(here, 'recording.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (source: string, selector: string): string => rules(source).find((r) => r.selector === selector)?.body ?? '';

describe('recording styles: brand rules', () => {
  it('use tokens only: no raw colour, no Ocra (that is the TURN relay), in the stylesheets or the sources', () => {
    for (const [name, text] of [['RecordingBadge.css', badgeCss], ['recording.css', recordingCss]] as const) {
      expect(text, name).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    }
    for (const f of readdirSync(here).filter((n) => /^Recording.*\.tsx$/.test(n) && !n.includes('.test.'))) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('the badge: Terracotta dot, neutral once paused or saving, the clock in the mono font', () => {
    expect(body(badgeCss, '.ae-rec__dot')).toContain('var(--accent-danger)');
    expect(body(badgeCss, ".ae-rec[data-state='paused'] .ae-rec__dot,\n.ae-rec[data-state='stopping'] .ae-rec__dot")).toContain('var(--text-secondary)');
    expect(body(badgeCss, '.ae-rec__time')).toContain('var(--font-mono)');
    expect(body(badgeCss, '.ae-rec')).toContain('var(--radius-pill)');
  });

  it('the badge folds its word into the accessible name in a narrow header, and honours reduced motion', () => {
    expect(badgeCss).toMatch(/@container limen \(max-width: \d+px\)/);
    expect(badgeCss).toContain('prefers-reduced-motion: reduce');
    expect(body(badgeCss, ".ae-rec[data-state='recording'] .ae-rec__dot")).toContain('animation');
  });

  it('the notice strip is a hairline Terracotta band, with radii from tokens only', () => {
    expect(body(recordingCss, '.ae-recnotice')).toContain('var(--accent-danger)');
    for (const r of rules(badgeCss + recordingCss)) if (/radius/.test(r.body)) expect(r.body).toMatch(/var\(--radius-(sm|md|lg|pill)\)/);
  });
});

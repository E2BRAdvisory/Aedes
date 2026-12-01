import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'settings.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('settings styles: brand rules', () => {
  it('use tokens only: no raw colour and no Ocra (that is the TURN relay), in the stylesheet or the sources of the tabs', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    for (const f of readdirSync(here).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.') && !/^(Connectivity|Shortcuts|VideoEffects|VideoShare|Styling)\./.test(n))) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
    // P5-T24: Styling is the colour editor (a #rrggbb accent for <input type="color"> and its help text): raw colours are its data, Ocra still never
    expect(readFileSync(join(here, 'Styling.tsx'), 'utf8')).not.toMatch(/accent-warn/);
  });

  it('draws sections with hairline rules and no shadow', () => {
    expect(body('.st-section')).toContain('1px solid var(--border-subtle)');
    expect(css).not.toMatch(/box-shadow/);
  });

  it('the level bar is Verde Ossidiana on a hairline track, and only moves smoothly when motion is welcome', () => {
    expect(body('.st-meter__fill')).toContain('var(--accent-primary)');
    expect(body('.st-meter')).toContain('var(--border-subtle)');
    const motion = css.slice(css.indexOf('@media (prefers-reduced-motion: no-preference)'));
    expect(motion).toContain('.st-meter__fill');
    expect(body('.st-meter__fill')).not.toContain('transition');
  });

  it('errors are Terracotta, the version in the about list uses the mono font, the brand name the display font, radii come from tokens', () => {
    expect(body(".st-status[data-tone='error']")).toContain('var(--accent-danger)');
    expect(body('.st-about__list dd')).toContain('var(--font-mono)');
    expect(body('.st-about__name')).toContain('var(--font-display)');
    for (const r of rules(css)) if (/radius/.test(r.body)) expect(r.body).toMatch(/var\(--radius-(sm|md|lg|pill)\)/);
  });

  it('keeps a visible keyboard focus on the controls it styles', () => {
    expect(body('.st-input:focus-visible')).toContain('var(--border-active)');
    expect(body('.st-link:focus-visible')).toContain('var(--border-active)');
  });

  it('the tab strip scrolls sideways instead of wrapping the tabs out of reach', () => {
    expect(body('.st-tabs__list')).toContain('overflow-x: auto');
    expect(body('.st-tabs__list .ae-tabs__tab')).toContain('flex: none');
  });
});

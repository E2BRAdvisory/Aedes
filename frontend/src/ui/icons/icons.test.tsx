// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import * as icons from './index';

const all = Object.entries(icons).filter(([name]) => /^[A-Z]\w*Icon$/.test(name));
const MIRRORED = ['ArrowLeftIcon', 'ArrowRightIcon', 'ChevronLeftIcon', 'ChevronRightIcon', 'MessageSquareIcon', 'PanelRightIcon', 'SendIcon'];

describe('icons', () => {
  it('exports the whole set (every glyph a component with a display name)', () => {
    expect(all.length).toBeGreaterThanOrEqual(50);
    for (const [name, Icon] of all) {
      expect(typeof Icon, name).toBe('function');
      expect((Icon as { displayName?: string }).displayName, name).toBe(name);
    }
  });

  it('draws on a 24 unit grid, stroke only, colour only through currentColor', () => {
    for (const [name, Icon] of all) {
      const html = renderToStaticMarkup((Icon as icons.IconComponent)({}));
      expect(html, name).toContain('viewBox="0 0 24 24"');
      expect(html, name).toContain('stroke="currentColor"');
      expect(html, name).toContain('fill="none"');
      // no literal colours anywhere in the markup
      expect(html, name).not.toMatch(/#[0-9a-fA-F]{3,8}|rgb|hsl/);
      expect(html.match(/(?:fill|stroke)="([^"]+)"/g)?.every((attr) => /="(?:none|currentColor)"/.test(attr)), name).toBe(true);
    }
  });

  it('is decorative by default and becomes an image with a label', () => {
    const decorative = renderToStaticMarkup(<icons.MicIcon />);
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).not.toContain('role=');
    const labelled = renderToStaticMarkup(<icons.MicIcon label="Microphone" />);
    expect(labelled).toContain('role="img"');
    expect(labelled).toContain('aria-label="Microphone"');
    expect(labelled).not.toContain('aria-hidden');
  });

  it('honours size and extra class names', () => {
    const html = renderToStaticMarkup(<icons.CheckIcon size={32} className="extra" />);
    expect(html).toContain('width="32"');
    expect(html).toContain('height="32"');
    expect(html).toMatch(/class="[^"]*\bae-icon\b[^"]*\bextra\b/);
  });

  it('marks exactly the directional glyphs for RTL mirroring', () => {
    const mirrored = all.filter(([, Icon]) => renderToStaticMarkup((Icon as icons.IconComponent)({})).includes('ae-icon--rtl-mirror')).map(([name]) => name);
    expect(mirrored.sort()).toEqual(MIRRORED);
  });

  it('ships the licence of the glyph set next to it', () => {
    const licence = readFileSync(fileURLToPath(new URL('./LICENSE', import.meta.url)), 'utf8');
    expect(licence).toContain('ISC License');
    expect(licence).toContain('Lucide');
  });
});

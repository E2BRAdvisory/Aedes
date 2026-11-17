import { describe, expect, it } from 'vitest';

import { lintText, ruleIds } from './lintText';

const RULE = 'aedes/no-raw-design-values';

async function brand(code: string, file = 'src/features/limen/Limen.tsx') {
  return (await lintText(code, file)).filter((m) => m.ruleId === RULE);
}

describe('aedes/no-raw-design-values (TSX style positions)', () => {
  it('accepts values that go through tokens.css variables', async () => {
    const code = `
      export const style = {
        color: 'var(--text-primary)',
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-lg)',
        boxShadow: 'none',
        outline: 'none',
        fill: 'currentColor',
        accent: 'rgb(var(--accent-rgb) / 50%)',
        mixed: 'color-mix(in srgb, var(--accent-primary) 40%, transparent)',
        corner: 'calc(var(--radius-md) - 2px)',
        radiusReset: 0,
      };
      export const icon = <path fill="var(--accent-primary)" stroke="currentColor" />;
    `;
    expect(await brand(code)).toEqual([]);
  });

  it('does not touch data that merely looks like a style: palettes, selectors, prose, radius-named fields', async () => {
    const code = `
      export const palette = ['#000000', '#ffffff', '#ff0000'];
      export const el = document.querySelector('#add');
      export const note = 'see issue #123';
      export const circle = { radius: 20, blurRadius: 10, cornerRadius: 4 };
      export const pen = { stroke: 'x', size: 4 };
    `;
    expect(await brand(code)).toEqual([]);
  });

  it('accepts style assignments that use tokens', async () => {
    const code = `
      export function paint(el: HTMLElement, ctx: CanvasRenderingContext2D) {
        el.style.color = 'var(--text-primary)';
        el.style.setProperty('--tile-accent', 'var(--accent-primary)');
        ctx.fillStyle = 'var(--accent-primary)';
      }
    `;
    expect(await brand(code)).toEqual([]);
  });

  it.each([
    ['hex colour in a style object', `export const s = { color: '#fff' };`],
    ['8-digit hex colour', `export const s = { background: '#1C2026CC' };`],
    ['rgb() function', `export const s = { color: 'rgb(0, 0, 0)' };`],
    ['rgba() with literal channels and a var alpha', `export const s = { color: 'rgba(255, 0, 0, var(--a))' };`],
    ['oklch() function', `export const s = { color: 'oklch(0.7 0.1 150)' };`],
    ['named colour in a colour property', `export const s = { border: '1px solid red' };`],
    ['any key inside the style attribute', `export const A = () => <div style={{ whatever: '#fff' }} />;`],
    ['named colour inside the style attribute', `export const A = () => <div style={{ background: 'hotpink' }} />;`],
    ['named colour in an SVG attribute', `export const i = <path fill="white" />;`],
    ['hex colour in an SVG attribute', `export const i = <path stroke="#00ff00" />;`],
    ['numeric radius (px in React)', `export const s = { borderRadius: 4 };`],
    ['raw radius string', `export const s = { borderRadius: '12px' };`],
    ['token radius followed by a raw one', `export const s = { borderRadius: 'var(--radius-md) 4px' };`],
    ['element style colour assignment', `export const f = (el: HTMLElement) => { el.style.color = 'red'; };`],
    ['canvas fillStyle', `export const f = (c: CanvasRenderingContext2D) => { c.fillStyle = '#fff'; };`],
    ['setProperty with a raw colour', `export const f = (el: HTMLElement) => { el.style.setProperty('--x', '#f00'); };`],
  ])('rejects %s', async (_label, code) => {
    expect((await brand(code)).length).toBeGreaterThan(0);
  });

  it('reports the offending value in the message', async () => {
    const [message] = await brand(`export const s = { color: '#ff00aa' };`);
    expect(message?.message).toContain('#ff00aa');
  });

  it.each([
    ['core code (colours are data there)', `export const s = { color: '#fff', radius: 20 };`, 'src/core/collab/pen.ts'],
    ['plain .ts files', `export const s = { color: '#fff' };`, 'src/features/whiteboard/palette.ts'],
    ['test files', `export const s = { color: '#fff' };`, 'src/features/limen/Limen.test.tsx'],
    ['e2e specs', `export const s = { color: '#fff' };`, 'tests/e2e/x.ts'],
  ])('is not applied to %s', async (_label, code, file) => {
    expect(await brand(code, file)).toEqual([]);
  });
});

describe('aedes/no-raw-design-values (CSS)', () => {
  it('accepts declarations that use variables and neutral keywords', async () => {
    const css = `.tile { color: var(--text-primary); background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius-lg); outline: none; border-color: currentColor; box-shadow: none; } .flat { border-radius: 0; } .mix { background: color-mix(in srgb, var(--accent-primary) 20%, transparent); }`;
    expect(ruleIds(await lintText(css, 'src/ui/tile.css'))).toEqual([]);
  });

  it.each([
    ['hex colour', `.a { color: #1C2026; }`],
    ['rgba()', `.a { background: rgba(0, 0, 0, 0.5); }`],
    ['rgba() with literal channels and var alpha', `.a { background: rgba(255, 0, 0, var(--a)); }`],
    ['named colour in a gradient', `.a { background: linear-gradient(red, var(--bg-surface)); }`],
    ['named colour in background-image', `.a { background-image: linear-gradient(red, blue); }`],
    ['named colour in a logical border', `.a { border-inline-start: 1px solid red; }`],
    ['named colour in a custom property', `:root { --accent: tomato; }`],
    ['raw radius', `.a { border-radius: 12px; }`],
    ['raw corner radius', `.a { border-top-left-radius: 4px; }`],
    ['raw logical corner radius', `.a { border-start-start-radius: 4px; }`],
    ['token plus raw radius', `.a { border-radius: var(--radius-md) 4px; }`],
    ['raw radius token redefined outside tokens.css', `:root { --radius-md: 12px; }`],
  ])('rejects %s', async (_label, css) => {
    expect(ruleIds(await lintText(css, 'src/ui/tile.css'))).toContain(RULE);
  });

  it('exempts public/tokens.css, the single source of raw values', async () => {
    const tokens = `:root { --bg-surface: #1C2026; --radius-md: 12px; } [data-theme="light"] { --bg-surface: #FFFFFF; }`;
    expect(ruleIds(await lintText(tokens, 'public/tokens.css'))).not.toContain(RULE);
  });

  it('still lints other stylesheets in public/', async () => {
    expect(ruleIds(await lintText(`.a { color: #fff; }`, 'public/extra.css'))).toContain(RULE);
  });
});

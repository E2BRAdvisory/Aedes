// P5-T29: one translation key per sentence, with the rendered element where the translator puts it.
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { tNode } from './nodes';

/** A `t` that only fills variables, like the real one. */
const fill = (template: string) => (key: string, options?: { vars?: Record<string, unknown> }): string => {
  const text = template === '' ? key : template;
  return text.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const value = options?.vars?.[name];
    return typeof value === 'string' ? value : '';
  });
};

describe('tNode', () => {
  it('renders the element inside the translated sentence, whatever the word order', () => {
    const english = render(<p>{tNode(fill(''), 'The room {{slug}} has not started yet.', {}, { slug: <b data-testid="n">ae-1234</b> })}</p>);
    expect(english.container.textContent).toBe('The room ae-1234 has not started yet.');
    expect(english.getByTestId('n').tagName).toBe('B');
    english.unmount();
    // Japanese puts the element first; Korean and Turkish after a particle; the element stays one node
    const japanese = render(<p>{tNode(fill('{{time}} 後に再試行してください'), 'Try again in {{time}}', {}, { time: <i data-testid="t">0:30</i> })}</p>);
    expect(japanese.container.textContent).toBe('0:30 後に再試行してください');
    expect(japanese.getByTestId('t').textContent).toBe('0:30');
  });

  it('wraps each element in <bdi> so that it keeps its own direction inside a right-to-left sentence', () => {
    const arabic = render(<p dir="rtl">{tNode(fill('الغرفة {{slug}} لم تبدأ بعد.'), 'k', {}, { slug: <span data-testid="s">ae-1234-abcd</span> })}</p>);
    const bdi = arabic.container.querySelectorAll('bdi');
    expect(bdi).toHaveLength(1);
    expect(bdi[0]?.querySelector('[data-testid="s"]')).not.toBeNull();
    expect(arabic.container.textContent).toBe('الغرفة ae-1234-abcd لم تبدأ بعد.');
  });

  it('handles several elements, repeated ones and a sentence without any', () => {
    const view = render(<p>{tNode(fill('{{a}} - {{b}} - {{a}}'), 'k', {}, { a: <u>A</u>, b: <s>B</s> })}</p>);
    expect(view.container.textContent).toBe('A - B - A');
    expect(view.container.querySelectorAll('u')).toHaveLength(2);
    expect(view.container.querySelectorAll('bdi')).toHaveLength(3);
    view.unmount();
    const plain = render(<p>{tNode(fill('No element here.'), 'k', {}, { a: <u>A</u> })}</p>);
    expect(plain.container.textContent).toBe('No element here.');
    expect(plain.container.querySelector('u')).toBeNull();
  });

  it('passes the namespace and the other variables on to t, and never shows the marker', () => {
    const seen: unknown[] = [];
    const t = (_key: string, options?: unknown): string => {
      seen.push(options);
      return 'Hold {{key}} for {{n}} s';
    };
    const view = render(<p>{tNode(t, 'k', { ns: 'labels', vars: { n: 3 } }, { key: <kbd>Space</kbd> })}</p>);
    expect(seen).toEqual([{ ns: 'labels', vars: { n: 3, key: '⟦key⟧' } }]);
    // the stub returns its template with the braces untouched, so the helper receives the marker-less text: nothing leaks
    expect(view.container.textContent).not.toContain('⟦');
  });

  it('drops a marker typed into a text variable: user text cannot place an element', () => {
    const t = (_key: string, options?: { vars?: Record<string, unknown> }): string => `Hello ${String(options?.vars?.['name'])} ${String(options?.vars?.['slug'])}`;
    const view = render(<p>{tNode(t, 'k', { vars: { name: '⟦slug⟧' } }, { slug: <b>X</b> })}</p>);
    expect(view.container.textContent).toBe('Hello slug X');
  });
});

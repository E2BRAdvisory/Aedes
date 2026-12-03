import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AvatarFallback, initialsOf } from './AvatarFallback';

afterEach(cleanup);

describe('initialsOf', () => {
  it.each([
    ['Marco Rossi', 'MR'],
    ['marco', 'M'],
    ['ada.lovelace', 'AL'],
    ['  ', '?'],
    ['', '?'],
    ['Anna Maria Bianchi', 'AB'],
    ['😀 Smile', '😀S'],
    ['élodie', 'É'],
    ['e\u0301lodie', '\u00c9'],
    ['👨‍👩‍👧 Family', '👨‍👩‍👧F'],
    ['👍🏽 Ok', '👍🏽O'],
    ['q\u0323\u0301x', 'Q\u0323\u0301'],
    ['\u202e', '?'],
    ['\u202e\u200b\u0000\u0007', '?'],
    ['\ud83d', '?'],
    ['\ud83dMarco', 'M'],
    ['\ude00 Zed', 'Z'],
    ['\u202eEve\u200b Ng', 'EN'],
    ['\u200d', '\u200d'],
  ])('%s -> %s', (name, expected) => {
    expect(initialsOf(name)).toBe(expected);
  });
});

describe('initialsOf without Intl.Segmenter', () => {
  it('falls back to code points', () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined });
    expect(initialsOf('😀 Smile')).toBe('😀S');
    expect(initialsOf('Marco Rossi')).toBe('MR');
  });
});

describe('AvatarFallback', () => {
  it('shows the Aedes symbol as a faint watermark behind the initials circle, hidden from assistive technology', () => {
    render(<AvatarFallback name="Marco Rossi" />);
    const root = screen.getByTestId('sp-avatar');
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(root.textContent).toBe('MR');
    expect(root.querySelector('svg.sp-avatar__mark.ae-mark')).not.toBeNull();
    expect(root.querySelector('.sp-avatar__initials')?.textContent).toBe('MR'); // its own element: the circle that sits above the mark
  });

  it('renders a hostile name as text only', () => {
    const name = '<img src=x onerror=alert(1)> <b>x</b>';
    const { container } = render(<AvatarFallback name={name} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('<');
  });

  it('uses a safe avatar, never an unsafe one', () => {
    const { container, rerender } = render(<AvatarFallback name="A B" avatar="https://example.org/a.png" />);
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://example.org/a.png');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img?.getAttribute('alt')).toBe('');
    expect(img?.getAttribute('loading')).toBe('lazy');
    for (const bad of ['javascript:alert(1)', 'http://example.org/a.png', 'https://127.0.0.1/a.png', 'data:image/svg+xml;base64,PHN2Zy8+']) {
      rerender(<AvatarFallback name="A B" avatar={bad} />);
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toContain('AB');
    }
  });

  it('falls back to initials when the image fails to load', () => {
    const { container } = render(<AvatarFallback name="Zed" avatar="https://example.org/missing.png" />);
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('Z');
  });
});

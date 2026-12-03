import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { Landing } from './Landing';

afterEach(() => {
  cleanup();
  resetI18n();
  window.localStorage.clear();
});

describe('Landing', () => {
  it('links to the customize-room and active-rooms pages', () => {
    render(<Landing />);
    expect(screen.getByRole('link', { name: 'Customize room' }).getAttribute('href')).toBe('/customizeRoom');
    expect(screen.getByRole('link', { name: 'Active rooms' }).getAttribute('href')).toBe('/activeRooms');
  });

  it('draws the Aedes symbol, decorative, above the display heading', () => {
    const { container } = render(<Landing />);
    const mark = container.querySelector('svg.ae-mark');
    expect(mark).not.toBeNull();
    expect(mark?.getAttribute('aria-hidden')).toBe('true');
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(mark?.compareDocumentPosition(h1)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('shows the recent room as a link only when the stored value is a valid room id', () => {
    window.localStorage.setItem('aedes:recent-room', 'weekly-sync');
    const { unmount } = render(<Landing />);
    expect(screen.getByRole('link', { name: 'weekly-sync' }).getAttribute('href')).toBe('/join/weekly-sync');
    unmount();
    window.localStorage.setItem('aedes:recent-room', 'https://evil.test/x');
    render(<Landing />);
    expect(screen.queryByText(/Recent room/)).toBeNull();
  });
});

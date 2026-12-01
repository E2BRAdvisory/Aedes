import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setGeo, type GeoOutgoing } from '../../app/services';
import { resetI18n } from '../../i18n';
import { GeoLocationCards } from './LocationCard';
import { installFakeGeo, type FakeGeo } from './testing';

let geo: FakeGeo;
beforeEach(() => {
  geo = installFakeGeo();
});
afterEach(() => {
  cleanup();
  setGeo(null);
  resetI18n();
});

const card = (n: number, over: Partial<GeoOutgoing> = {}): GeoOutgoing => ({ requestId: `r${String(n)}`, targetId: `p${String(n)}`, targetName: `Bo ${String(n)}`, status: 'waiting', ...over });
const POS = { lat: 45.5, lon: 9.1, accuracy: 12.4, altitude: 120, timestamp: 1_700_000_000_000 };

describe('GeoLocationCards', () => {
  it('is a polite live region that is always there, and empty (nothing to read) without cards', () => {
    render(<GeoLocationCards />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
    geo.set({ incoming: [], outgoing: [card(1)] });
    expect(region.textContent).toContain('Waiting for Bo 1 to answer…'); // the same region: the addition is announced
  });

  it('newest first, each card named after its participant', () => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1), card(2), card(3)] });
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['Location of Bo 3', 'Location of Bo 2', 'Location of Bo 1']);
  });

  it.each([
    ['waiting', 'Waiting for Bo 1 to answer…'],
    ['denied', 'Bo 1 declined to share a location.'],
    ['unavailable', 'The location of Bo 1 is not available.'],
    ['timeout', 'The device of Bo 1 could not get a location in time.'],
    ['expired', 'Bo 1 did not answer in time.'],
    ['left', 'Bo 1 left the room.'],
    ['unreadable', 'The location sent by Bo 1 could not be read.'],
  ] as const)('status %s says: %s', (status, text) => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1, { status })] });
    const a = screen.getByRole('article');
    expect(a.textContent).toContain(text);
    expect(within(a).queryByRole('link')).toBeNull();
    expect(a.getAttribute('data-status')).toBe(status);
  });

  it('a granted card shows the coordinates (mono), the accuracy, the time of the fix and the link; the link only points to OpenStreetMap', () => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1, { status: 'granted', position: POS })] });
    const a = screen.getByRole('article');
    expect(within(a).getByText('45.500000, 9.100000').className).toContain('ae-geo-card__coords');
    expect(within(a).getByText(/Accuracy about 12 m/)).toBeTruthy();
    expect(within(a).getByText(/Taken at \d/)).toBeTruthy();
    const link = within(a).getByRole('link', { name: 'Open in OpenStreetMap' });
    expect(link.getAttribute('href')).toBe('https://www.openstreetmap.org/?mlat=45.500000&mlon=9.100000#map=16/45.500000/9.100000');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(a.textContent).toContain('Nothing is sent there until you follow the link.');
  });

  it('the time of the fix is shown only when the timestamp is a date: never "Invalid Date"', () => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1, { status: 'granted', position: { ...POS, timestamp: 8_640_000_000_000_001 } })] });
    const a = screen.getByRole('article');
    expect(a.textContent).toContain('45.500000, 9.100000');
    expect(a.textContent).toContain('Accuracy about 12 m');
    expect(a.textContent).not.toMatch(/Taken at|Invalid/);
    geo.set({ incoming: [], outgoing: [card(1, { status: 'granted', position: POS })] });
    expect(screen.getByRole('article').textContent).toMatch(/Taken at \d/);
  });

  it('a waiting card cannot be dismissed (the button is disabled and does nothing); an answered one can', async () => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1)] });
    const button = within(screen.getByRole('article')).getByRole<HTMLButtonElement>('button', { name: 'Dismiss' });
    expect(button.disabled).toBe(true);
    await userEvent.setup().click(button);
    expect(geo.dismiss).not.toHaveBeenCalled();
    geo.set({ incoming: [], outgoing: [card(1, { status: 'denied' })] });
    expect(within(screen.getByRole('article')).getByRole<HTMLButtonElement>('button', { name: 'Dismiss' }).disabled).toBe(false);
  });

  it('the name of a participant is text, never markup', () => {
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1, { targetName: '<b onclick=x>Bo</b>' })] });
    expect(screen.getByRole('article').querySelector('b')).toBeNull();
    expect(screen.getByRole('article').getAttribute('aria-label')).toBe('Location of <b onclick=x>Bo</b>');
  });

  it('Dismiss goes to the engine (which forgets the position) and the focus stays in the room', async () => {
    const main = document.createElement('main');
    main.id = 'main';
    main.tabIndex = -1;
    document.body.append(main);
    render(<GeoLocationCards />);
    geo.set({ incoming: [], outgoing: [card(1, { status: 'granted', position: POS })] });
    await userEvent.setup().click(within(screen.getByRole('article')).getByRole('button', { name: 'Dismiss' }));
    expect(geo.dismiss).toHaveBeenCalledExactlyOnceWith('r1');
    expect(document.activeElement).toBe(main);
    main.remove();
  });

  it('follows a card that changes state in place (waiting, then the answer) without remounting the region', () => {
    render(<GeoLocationCards />);
    const region = screen.getByRole('status');
    geo.set({ incoming: [], outgoing: [card(1)] });
    act(() => undefined);
    geo.set({ incoming: [], outgoing: [card(1, { status: 'granted', position: POS })] });
    expect(screen.getByRole('status')).toBe(region);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(region.textContent).toContain('45.500000, 9.100000');
  });
});

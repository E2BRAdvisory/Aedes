// P5-T22: the About tab.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_BRAND, loadBrand } from '../../app/brand';
import { AboutSettings, readAppVersion } from './About';
import { loadEnglish, resetSettingsState } from './testing';

const setVersion = (content: string | null): void => {
  document.querySelector('meta[name="aedes-version"]')?.remove();
  if (content === null) return;
  const meta = document.createElement('meta');
  meta.name = 'aedes-version';
  meta.content = content;
  document.head.append(meta);
};

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
  setVersion(null);
});
afterEach(() => {
  cleanup();
  setVersion(null);
  resetSettingsState();
});

describe('AboutSettings', () => {
  it('shows the brand of the deployment, the version, the licence and the privacy notice', () => {
    setVersion('1.15.0');
    render(<AboutSettings />);
    expect(screen.getByText(DEFAULT_BRAND.name)).toBeTruthy();
    expect(screen.getByText(DEFAULT_BRAND.title)).toBeTruthy();
    expect(screen.getByText(DEFAULT_BRAND.description)).toBeTruthy();
    expect(screen.getByText('1.15.0')).toBeTruthy();
    expect(screen.getByText('MIT')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Privacy notice' });
    expect(link.getAttribute('href')).toBe('/privacy');
    expect(link.getAttribute('target')).toBe('_blank'); // the room stays open
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('says that the media go from browser to browser', () => {
    render(<AboutSettings />);
    expect(screen.getByText(/travel directly between the participants/)).toBeTruthy();
  });

  it('a version that is missing or does not look like one shows a dash', () => {
    expect(readAppVersion()).toBe('-');
    setVersion('1.2.3"><img src=x onerror=alert(1)>');
    expect(readAppVersion()).toBe('-');
    setVersion('1.2.3-rc.1+abc');
    expect(readAppVersion()).toBe('1.2.3-rc.1+abc');
  });

  it('the brand strings of the server are text, never markup', async () => {
    const hostile = '<img src=x onerror=alert(1)>Evil';
    render(<AboutSettings />);
    const reply = (message: unknown) => (() => Promise.resolve({ ok: true, json: () => Promise.resolve({ message }) } as Response)) as typeof fetch;
    await act(async () => {
      await loadBrand({ fetch: reply({ app: { name: hostile, title: '<b>t</b>', description: 'd' } }), storage: null });
    });
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(screen.getByText('<b>t</b>')).toBeTruthy();
    await act(async () => {
      await loadBrand({ fetch: reply(false), storage: null }); // back to the defaults for the other suites
    });
    expect(screen.getByText(DEFAULT_BRAND.name)).toBeTruthy();
  });
});

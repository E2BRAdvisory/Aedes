import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { EMPTY_CATALOG, parseThemes, startThemeSync, themesStore } from '../../app/themes';
import { settingsStore } from '../../store/settingsStore';
import { Styling } from './Styling';

const OCEAN = { '--accent-primary': '#4f9fd6', '--border-active': '#4f9fd6', '--accent-primary-bg': 'rgba(79, 159, 214, 0.14)' };
const PAPER = { '--bg-canvas': '#f7f5f0', '--bg-surface': '#ebe8e0', '--bg-surface-hover': '#e0dcd2', '--text-primary': '#15171a', '--text-secondary': '#4a4740', '--text-muted': '#6f6b62', '--accent-primary': '#1f6b5a', '--border-active': '#1f6b5a' };

const serve = (message: unknown): void => {
  themesStore.setState({ status: 'ready', catalog: parseThemes(message) });
};

beforeEach(() => {
  settingsStore.getState().resetAll();
  themesStore.setState({ status: 'idle', catalog: EMPTY_CATALOG });
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('style');
});

const radio = (name: string): HTMLInputElement => screen.getByRole<HTMLInputElement>('radio', { name });

describe('Styling', () => {
  it('offers Dark, Light and Custom, with Dark checked by default', () => {
    render(<Styling />);
    expect(screen.getByRole('group', { name: 'Choose a theme' })).toBeTruthy();
    expect(radio('Dark').checked).toBe(true);
    expect(radio('Light').checked).toBe(false);
    expect(radio('Custom').checked).toBe(false);
  });

  it('picking Light saves the choice and the page follows', async () => {
    const stop = startThemeSync({ fetch: (() => Promise.resolve({ ok: false } as Response)) });
    render(<Styling />);
    await userEvent.click(radio('Light'));
    expect(settingsStore.getState()).toMatchObject({ theme: 'light', themeChosen: true });
    expect(radio('Light').checked).toBe(true);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    await userEvent.click(radio('Dark'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    stop();
  });

  it('lists the presets of the server by name, as text, and checks the default one for a user who never picked', async () => {
    serve({ default: 'ocean', presets: { ocean: OCEAN, paper: PAPER } });
    render(<Styling />);
    expect(radio('ocean').checked).toBe(true);
    expect(radio('Dark').checked).toBe(false);
    await userEvent.click(radio('paper'));
    expect(settingsStore.getState()).toMatchObject({ theme: 'preset', themePreset: 'paper', themeChosen: true });
    expect(radio('paper').checked).toBe(true);
    expect(radio('ocean').checked).toBe(false);
  });

  it('checks Light when the server default is "light" and the user never picked', async () => {
    serve({ default: 'light', presets: { ocean: OCEAN } });
    render(<Styling />);
    expect(radio('Light').checked).toBe(true);
    expect(radio('Dark').checked).toBe(false);
    await userEvent.click(radio('Dark'));
    expect(radio('Dark').checked).toBe(true);
  });

  it('keeps the choice of the user over the default of the server', async () => {
    serve({ default: 'ocean', presets: { ocean: OCEAN } });
    render(<Styling />);
    await userEvent.click(radio('Dark'));
    expect(radio('Dark').checked).toBe(true);
    expect(radio('ocean').checked).toBe(false);
  });

  it('falls back to Dark when the saved preset is no longer offered', () => {
    settingsStore.getState().set('theme', 'preset');
    settingsStore.getState().set('themePreset', 'gone');
    settingsStore.getState().set('themeChosen', true);
    serve({ presets: { ocean: OCEAN } });
    render(<Styling />);
    expect(radio('Dark').checked).toBe(true);
  });

  it('says how many presets were left out for their colours', () => {
    serve({ presets: { dim: { '--text-primary': '#1c2026' }, ocean: OCEAN } });
    render(<Styling />);
    expect(screen.queryByRole('radio', { name: 'dim' })).toBeNull();
    expect(screen.getByText('Themes of this server that are not listed because their colours are hard to read: 1')).toBeTruthy();
  });

  describe('custom accent', () => {
    const field = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('textbox', { name: 'Accent colour' });

    it('a valid colour is saved, becomes the Custom theme and is shown', async () => {
      const stop = startThemeSync({ fetch: (() => Promise.resolve({ ok: false } as Response)) });
      render(<Styling />);
      await userEvent.clear(field());
      await userEvent.type(field(), '#4fb39a');
      expect(settingsStore.getState().theme).toBe('dark'); // typing alone changes nothing: '#4fb' is a colour too
      await userEvent.keyboard('{Enter}');
      expect(settingsStore.getState()).toMatchObject({ theme: 'custom', customAccent: '#4fb39a', themeChosen: true });
      expect(radio('Custom').checked).toBe(true);
      expect(field().getAttribute('aria-invalid')).toBe('false');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.documentElement.style.getPropertyValue('--accent-primary')).toBe('#4fb39a');
      stop();
    });

    it('refuses a colour that is not a colour, says why, and saves nothing', async () => {
      render(<Styling />);
      await userEvent.clear(field());
      await userEvent.type(field(), 'red{Enter}');
      expect(settingsStore.getState().customAccent).toBeNull();
      expect(settingsStore.getState().theme).toBe('dark');
      expect(field().getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByRole('alert').textContent).toContain('like #4fb39a');
      expect(field().getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id);
    });

    it('refuses a colour that cannot be read on the background, with the reason', async () => {
      render(<Styling />);
      await userEvent.clear(field());
      await userEvent.type(field(), '#1f2329{Enter}');
      expect(settingsStore.getState().customAccent).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('too close to the background');
    });

    it('does not let a typo that was refused replace the colour that was saved', async () => {
      settingsStore.getState().set('customAccent', '#4fb39a');
      render(<Styling />);
      await userEvent.clear(field());
      await userEvent.type(field(), '#12{Enter}');
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(settingsStore.getState().customAccent).toBe('#4fb39a');
      await userEvent.tab(); // leaving the field with the bad value does not save it either
      expect(settingsStore.getState().customAccent).toBe('#4fb39a');
    });

    it('clears the error as soon as the colour is valid again', async () => {
      render(<Styling />);
      await userEvent.clear(field());
      await userEvent.type(field(), '#4f{Enter}');
      expect(screen.getByRole('alert')).toBeTruthy();
      await userEvent.type(field(), 'a'); // typing again takes the message away until the next Enter
      expect(screen.queryByRole('alert')).toBeNull();
      await userEvent.keyboard('{Enter}');
      expect(settingsStore.getState().customAccent).toBe('#4fa');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('the native colour picker goes through the same check', () => {
      render(<Styling />);
      const picker = screen.getByLabelText<HTMLInputElement>('Pick the accent colour');
      fireEvent.change(picker, { target: { value: '#5fc3aa' } }); // a value the picker can produce: always #rrggbb
      expect(settingsStore.getState()).toMatchObject({ customAccent: '#5fc3aa', theme: 'custom' });
      fireEvent.change(picker, { target: { value: '#1f2329' } });
      expect(settingsStore.getState().customAccent).toBe('#5fc3aa'); // too dark: refused, the saved colour stays
      expect(screen.getByRole('alert')).toBeTruthy();
    });
  });

  it('"Back to the default theme" returns to the server default', async () => {
    serve({ default: 'ocean', presets: { ocean: OCEAN } });
    render(<Styling />);
    await userEvent.click(radio('Light'));
    await userEvent.click(screen.getByRole('button', { name: 'Back to the default theme' }));
    expect(settingsStore.getState()).toMatchObject({ theme: 'dark', themePreset: null, themeChosen: false });
    expect(radio('ocean').checked).toBe(true);
  });

  it('is not shown when the operator switched the Styling tab off', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { styling: false } }) });
    const { container } = render(<Styling />);
    expect(container.textContent).toBe('');
  });

  it('every control is reachable with the keyboard', async () => {
    render(<Styling />);
    await userEvent.tab();
    expect(document.activeElement).toBe(radio('Dark')); // the checked radio of the group is the tab stop
    await userEvent.keyboard('{ArrowDown}');
    expect(radio('Light').checked).toBe(true);
    expect(settingsStore.getState().theme).toBe('light');
  });
});

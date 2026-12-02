// P5-T28: the /maker page.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { matchRoute } from '../navigation';
import { Router } from '../router';
import { loadEmbedMaker, type EmbedMakerModule } from '../services';
import { Maker as MakerPage } from './Maker';

let snippet: EmbedMakerModule;
function Maker() {
  return <MakerPage snippet={snippet} />;
}

beforeEach(async () => {
  snippet = await loadEmbedMaker();
  window.history.replaceState(null, '', '/maker');
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function code(): string {
  return screen.getByLabelText<HTMLTextAreaElement>('Code to copy').value;
}

describe('/maker', () => {
  it('is a real route with a focused heading and one main landmark', async () => {
    expect(matchRoute('/maker')).toEqual({ name: 'maker' });
    render(<Router />);
    const h = await screen.findByRole('heading', { level: 1, name: 'Embed maker' });
    expect(document.activeElement).toBe(h);
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('starts from this address and asks for a room before it shows code', () => {
    render(<Maker />);
    expect(screen.getByLabelText<HTMLInputElement>('Aedes address').value).toBe(window.location.origin);
    expect(code()).toBe('');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Copy code' }).disabled).toBe(true);
    expect(screen.getByText('Use letters, digits, dash and underscore for the room name.')).toBeTruthy();
  });

  it('writes the code as the form changes and shows an invalid address as an error', async () => {
    const user = userEvent.setup();
    render(<Maker />);
    await user.type(screen.getByLabelText('Room'), 'standup');
    expect(code()).toContain('new AedesIframeApi(');
    await user.clear(screen.getByLabelText('Aedes address'));
    await user.type(screen.getByLabelText('Aedes address'), 'javascript:alert(1)');
    expect(screen.getByRole('alert').textContent).toContain('host name');
    expect(code()).toBe('');
    await user.clear(screen.getByLabelText('Aedes address'));
    await user.type(screen.getByLabelText('Aedes address'), 'meet.example.org');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kind' }), 'iframe');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Microphone' }), 'false');
    expect(code()).toContain('<iframe');
    expect(code()).toContain('src="https://meet.example.org/join/standup?audio=false"');
  });

  it('switches to the widget fields', async () => {
    const user = userEvent.setup();
    render(<Maker />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kind' }), 'widget');
    expect(screen.queryByLabelText('Frame title (accessible name)')).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Theme' }), 'light');
    expect(code()).toContain('data-theme="light"');
    expect(code()).toContain('data-aedes-widget');
  });

  it('keeps hostile text inert: the code is a value, never markup', async () => {
    const user = userEvent.setup();
    render(<Maker />);
    await user.type(screen.getByLabelText('Room'), 'standup');
    await user.type(screen.getByLabelText('Display name'), '</script><img src=x>');
    expect(document.querySelector('img')).toBeNull();
    expect(code()).not.toContain('</script><img');
  });

  it('copies the code and says so; a refused copy is reported', async () => {
    const user = userEvent.setup();
    render(<Maker />);
    await user.type(screen.getByLabelText('Room'), 'standup');
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await user.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith(code());
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('Code copied.'); });
    writeText.mockImplementationOnce(() => Promise.reject(new Error('denied')));
    await user.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('Could not copy'); });
  });
});

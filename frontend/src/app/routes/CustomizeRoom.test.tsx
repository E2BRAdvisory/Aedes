import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { announcer } from '../../ui/announcer';
import { parseJoinParams } from '../joinParams';
import { syncLocation } from '../navigation';
import { Router } from '../router';
import { clavisService } from '../services';
import { CustomizeRoom } from './CustomizeRoom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = window.location.origin;
const assign = vi.fn();
const link = () => screen.getByLabelText<HTMLInputElement>('Invite link').value;
const setSlug = async (slug: string) => {
  const box = screen.getByLabelText('Room name');
  await userEvent.clear(box);
  if (slug !== '') await userEvent.type(box, slug);
};

beforeEach(() => {
  window.history.replaceState(null, '', '/customizeRoom');
  clavisService.reset({ forget: true });
  announcer.clear();
  assign.mockReset();
  vi.spyOn(window.location, 'assign').mockImplementation(assign);
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(navigator, 'share');
  clavisService.reset({ forget: true });
  window.history.replaceState(null, '', '/');
  syncLocation();
});

describe('/customizeRoom', () => {
  it('is routed (not the "pending" page)', () => {
    syncLocation();
    render(<Router />);
    expect(screen.getByRole('heading', { level: 1, name: 'Customize room' })).toBeTruthy();
  });

  it('starts with a generated slug and its plain join link', () => {
    render(<CustomizeRoom />);
    const slug = screen.getByLabelText<HTMLInputElement>('Room name').value;
    expect(slug).toMatch(/^ae-[a-z0-9]{4}-[a-z0-9]{4}$/);
    expect(link()).toBe(`${ORIGIN}/join/${slug}`);
    expect(screen.getByLabelText<HTMLInputElement>('Invite link').readOnly).toBe(true);
  });

  it('duration presets and options become join parameters that the join page reads back', async () => {
    render(<CustomizeRoom />);
    await setSlug('weekly-sync');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Duration' }), '45');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Microphone at start' }), 'off');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Chat panel at start' }), 'on');
    await userEvent.type(screen.getByLabelText('Display name (optional)'), 'Ada & Co');
    const url = new URL(link());
    expect(url.pathname).toBe('/join/weekly-sync');
    expect(url.searchParams.get('duration')).toBe('00:45:00');
    const parsed = parseJoinParams('weekly-sync', url.search);
    expect(parsed).toEqual({ ok: true, params: { roomId: 'weekly-sync', audio: false, chat: true, name: 'Ada & Co', durationSec: 2700 } });
  });

  it('a custom duration takes whole minutes; anything else is an error and blocks the actions', async () => {
    render(<CustomizeRoom />);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Duration' }), 'custom');
    await userEvent.type(screen.getByLabelText('Minutes'), '1.5');
    expect(screen.getByRole('alert').textContent).toContain('whole number of minutes');
    expect(link()).toBe('');
    for (const name of ['Copy link', 'Send by email', 'Open room']) expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    await userEvent.clear(screen.getByLabelText('Minutes'));
    await userEvent.type(screen.getByLabelText('Minutes'), '75');
    expect(new URL(link()).searchParams.get('duration')).toBe('01:15:00');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an invalid room name shows the error and no link', async () => {
    render(<CustomizeRoom />);
    await setSlug('a/b');
    expect(screen.getByRole('alert').textContent).toContain('Use letters, digits');
    expect(link()).toBe('');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Open room' }).disabled).toBe(true);
    await setSlug('');
    expect(link()).toBe('');
  });

  it('the end-to-end key: generated on switch-on, in the field as a property and NEVER in the markup; gone on switch-off', async () => {
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('switch', { name: 'End-to-end key in the link' }));
    const first = link();
    const key = /#clavis=([A-Za-z0-9_-]{43})$/.exec(first)?.[1];
    expect(key).toBeDefined();
    expect(document.body.innerHTML).not.toContain(key);
    expect(JSON.stringify(announcer.getSnapshot())).not.toContain(key);
    await userEvent.click(screen.getByRole('switch', { name: 'End-to-end key in the link' }));
    expect(link()).not.toContain('#');
    await userEvent.click(screen.getByRole('switch', { name: 'End-to-end key in the link' }));
    expect(link()).not.toBe(first); // a new key each time it is switched on
  });

  it('copy writes the full link (with the key) to the clipboard and says so', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('switch', { name: 'End-to-end key in the link' }));
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(link());
    expect(link()).toContain('#clavis=');
    expect(screen.getByRole('status').textContent).toBe('Invite link copied');
  });

  it('no Clipboard API: the field is focused with the link selected and the page says to copy by hand', async () => {
    Reflect.deleteProperty(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    const field = screen.getByLabelText<HTMLInputElement>('Invite link');
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(field.value.length);
    expect(screen.getByRole('status').textContent).toContain('Copying did not work');
  });

  it('a rejected clipboard write takes the same way out', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(screen.getByRole('status').textContent).toContain('Copying did not work');
  });

  it('Web Share only when the browser has it; the shared URL is the link', async () => {
    const { unmount } = render(<CustomizeRoom />);
    expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
    unmount();
    const share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('button', { name: 'Share…' }));
    expect(share).toHaveBeenCalledTimes(1);
    expect((share.mock.calls[0] as unknown[])[0]).toMatchObject({ url: link() });
  });

  it('a share that fails says so', async () => {
    Object.defineProperty(navigator, 'share', { value: () => Promise.reject(new DOMException('x', 'NotAllowedError')), configurable: true });
    render(<CustomizeRoom />);
    await userEvent.click(screen.getByRole('button', { name: 'Share…' }));
    expect(screen.getByRole('status').textContent).toBe('Sharing did not work. Copy the invite link instead.');
  });

  it('email: a mailto: whose encoded body holds the link', async () => {
    render(<CustomizeRoom />);
    await setSlug('weekly');
    await userEvent.click(screen.getByRole('button', { name: 'Send by email' }));
    const url = String(assign.mock.calls[0]?.[0]);
    expect(url.startsWith('mailto:?subject=')).toBe(true);
    expect(decodeURIComponent(url)).toContain(`${ORIGIN}/join/weekly`);
  });

  it('"Open room" hands the key to the key service and navigates WITHOUT a fragment, keeping the parameters', async () => {
    render(<CustomizeRoom />);
    await setSlug('weekly');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Camera at start' }), 'off');
    await userEvent.click(screen.getByRole('switch', { name: 'End-to-end key in the link' }));
    const key = /#clavis=([A-Za-z0-9_-]{43})$/.exec(link())?.[1] ?? '';
    await act(async () => {
      screen.getByRole('button', { name: 'Open room' }).click();
      await clavisService.ready();
    });
    expect(window.history.state).toMatchObject({ aedesSkipWait: true });
    expect(window.location.pathname).toBe('/join/weekly');
    expect(window.location.search).toBe('?video=false');
    expect(window.location.hash).toBe('');
    expect(clavisService.shareFragment()).toBe(`#clavis=${key}`);
  });

  it('without a key it opens the room with the parameters and no key service call', async () => {
    render(<CustomizeRoom />);
    await setSlug('weekly');
    await userEvent.click(screen.getByRole('button', { name: 'Open room' }));
    expect(window.location.pathname).toBe('/join/weekly');
    expect(clavisService.shareFragment()).toBe('');
  });
});

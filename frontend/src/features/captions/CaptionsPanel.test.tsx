import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setCaptions } from '../../app/services';
import { resetI18n } from '../../i18n';
import { collabStore, type CaptionLine } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { peerInfo } from '../../store/testing';
import { installErrorTexts } from '../moderation/testing';
import { CaptionsPanel } from './CaptionsPanel';
import { ME, fakeCaptions, resetCaptionsState, type FakeCaptions } from './testing';

let api: FakeCaptions;
beforeEach(() => {
  resetCaptionsState();
  api = fakeCaptions();
  setCaptions(api);
});
afterEach(() => {
  cleanup();
  resetI18n();
  setCaptions(null);
  vi.restoreAllMocks();
});

const line = (peerId: string, text: string, over: Partial<CaptionLine> = {}): CaptionLine => ({ peerId, text, final: true, lang: null, at: 1, ...over });
const put = (...lines: CaptionLine[]): void => {
  act(() => {
    for (const l of lines) collabStore.getState().addCaption(l);
  });
};
const patch = (p: Partial<ReturnType<typeof collabStore.getState>['captions']>): void => {
  act(() => {
    collabStore.getState().setCaptionsState(p);
  });
};
const box = (): HTMLElement | null => document.querySelector<HTMLElement>('.ae-captions');

describe('CaptionsPanel: when it shows', () => {
  it('is absent while the room is not captioned and there is nothing to read or save', () => {
    render(<CaptionsPanel />);
    expect(box()).toBeNull();
  });

  it('shows while the room is captioned, while the local capture runs or has failed, and while a transcript is left', () => {
    render(<CaptionsPanel />);
    patch({ running: true });
    expect(box()).not.toBeNull();
    patch({ running: false });
    expect(box()).toBeNull();
    patch({ capture: 'denied' });
    expect(box()).not.toBeNull();
    patch({ capture: 'off' });
    put(line('p1', 'hello'));
    expect(box()).not.toBeNull(); // the captions ended but the text is still there to save
    act(() => {
      collabStore.getState().clearCaptionLines();
    });
    expect(box()).toBeNull();
  });

  it('says what the capture is doing, in the right tone (Verde while listening, Terracotta for a refusal)', () => {
    render(<CaptionsPanel />);
    const status = (): HTMLElement => within(box() as HTMLElement).getAllByRole('status')[0] as HTMLElement;
    patch({ running: true });
    expect(status().textContent).toBe('Captions are on in this room');
    patch({ capture: 'listening', captureLang: 'it-IT' });
    expect(status().textContent).toBe('Listening');
    expect(status().getAttribute('data-tone')).toBe('on');
    patch({ capture: 'paused' });
    expect(status().textContent).toBe('Paused: your microphone is off');
    expect(status().getAttribute('data-tone')).toBe('idle');
    patch({ capture: 'denied' });
    expect(status().textContent).toBe('Speech recognition was not allowed');
    expect(status().getAttribute('data-tone')).toBe('error');
    patch({ capture: 'unavailable' });
    expect(status().textContent).toBe('Speech recognition is not available');
    expect(status().getAttribute('data-tone')).toBe('error');
  });
});

describe('CaptionsPanel: the transcript', () => {
  it('names the author: "You", the peer\'s current name, else the name kept with the line', () => {
    act(() => {
      peersStore.getState().setPeers(peerInfo(ME), [peerInfo('p1', { displayName: 'Ada' })]);
    });
    put(line(ME, 'mine'), line('p1', 'hers'), line('gone', 'left early', { name: 'Bruno' }), line('nobody', 'who?'));
    render(<CaptionsPanel />);
    const items = within(screen.getByRole('log')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['Youmine', 'Adahers', 'Brunoleft early', 'Participantwho?']);
  });

  it('renders names and text as text, never as markup', () => {
    put(line('p1', '<img src=x onerror=alert(1)> <b>bold</b>', { name: '<script>x()</script>' }));
    render(<CaptionsPanel />);
    const log = screen.getByRole('log');
    expect(log.querySelector('img, b, script')).toBeNull();
    expect(log.textContent).toContain('<img src=x onerror=alert(1)> <b>bold</b>');
    expect(log.textContent).toContain('<script>x()</script>');
  });

  it('only the final lines are announced: an interim line is hidden from assistive technology', () => {
    put(line('p1', 'half a sen', { final: false }));
    render(<CaptionsPanel />);
    const log = screen.getByRole('log');
    expect(log.getAttribute('aria-live')).toBe('polite');
    expect(log.querySelector('li')?.getAttribute('aria-hidden')).toBe('true');
    put(line('p1', 'half a sentence', { final: true }));
    expect(log.querySelectorAll('li')).toHaveLength(1);
    expect(log.querySelector('li')?.getAttribute('aria-hidden')).toBeNull();
  });

  it('marks the language of a line (for the screen reader and the text direction)', () => {
    put(line('p1', 'مرحبا', { lang: 'ar-SA' }));
    render(<CaptionsPanel />);
    const text = screen.getByText('مرحبا');
    expect(text.getAttribute('lang')).toBe('ar-SA');
    expect(text.getAttribute('dir')).toBe('auto');
  });

  it('shows the last four lines in the compact box and all of them when maximised', async () => {
    put(...['a', 'b', 'c', 'd', 'e', 'f'].map((t, i) => line('p1', t, { at: i + 1 })));
    render(<CaptionsPanel />);
    expect(within(screen.getByRole('log')).getAllByRole('listitem')).toHaveLength(4);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Maximise the captions' }));
    expect(within(screen.getByRole('log')).getAllByRole('listitem')).toHaveLength(6);
  });

  it('the pieces of a long utterance (same author, same instant) are all shown, with no duplicate-key warning', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    put(line('p1', 'first piece', { at: 5 }), line('p1', 'second piece', { at: 5 }), line('p1', 'third piece', { at: 5 }));
    render(<CaptionsPanel />);
    expect(within(screen.getByRole('log')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Participantfirst piece', 'Participantsecond piece', 'Participantthird piece']);
    expect(error).not.toHaveBeenCalled();
  });

  it('says it is waiting while the room is captioned and nobody has spoken', () => {
    patch({ running: true });
    render(<CaptionsPanel />);
    expect(screen.getByText('Waiting for someone to speak')).toBeTruthy();
    expect(screen.queryByRole('log')).toBeNull();
  });
});

describe('CaptionsPanel: pin, maximise, save, clean', () => {
  it('pin and maximise are toggles with their state in the store, on the element and in aria-pressed', async () => {
    put(line('p1', 'hello'));
    render(<CaptionsPanel />);
    const user = userEvent.setup();
    const pin = screen.getByRole('button', { name: 'Pin the captions under the video' });
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    await user.click(pin);
    expect(collabStore.getState().captions.pinned).toBe(true);
    expect(box()?.getAttribute('data-pinned')).toBe('true');
    expect(screen.getByRole('button', { name: 'Unpin the captions' }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Maximise the captions' }));
    expect(box()?.getAttribute('data-maximized')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Restore the captions' }));
    expect(collabStore.getState().captions.maximized).toBe(false);
  });

  it('Escape in the maximised box restores it and does nothing otherwise', async () => {
    put(line('p1', 'hello'));
    render(<CaptionsPanel />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Maximise the captions' }));
    await user.keyboard('{Escape}');
    expect(collabStore.getState().captions.maximized).toBe(false);
    await user.keyboard('{Escape}');
    expect(collabStore.getState().captions.maximized).toBe(false);
    expect(box()).not.toBeNull();
  });

  it('saves the final lines as a plain text file named after the room; disabled until there is one', async () => {
    let saved: { blob: Blob; name: string } | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      saved = { blob: b as Blob, name: '' };
      return 'blob:captions';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    put(line('p1', 'only an interim', { final: false, name: 'Ada' }));
    render(<CaptionsPanel />);
    const save = screen.getByRole('button', { name: 'Save the transcript' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    put(line('p1', 'only an interim', { final: true, name: 'Ada' }), line(ME, 'and me'));
    await userEvent.setup().click(save);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^captions-room-1-\d{8}-\d{4}\.txt$/);
    const blob = (saved as { blob: Blob } | null)?.blob as Blob;
    expect(blob.type).toBe('text/plain;charset=utf-8');
    const text = await blob.text();
    expect(text).toContain('Ada: only an interim\nYou: and me\n');
    expect(text.split('\n')[0]).toContain('room-1');
  });

  it('clean empties the transcript (and the box goes when nothing else keeps it)', async () => {
    put(line('p1', 'hello'));
    render(<CaptionsPanel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear the transcript' }));
    expect(collabStore.getState().captions.lines).toEqual([]);
    expect(box()).toBeNull();
  });
});

describe('CaptionsPanel: the controls of the capture', () => {
  it('the language select is there only while capturing, shows the capture language, and changes it', async () => {
    patch({ running: true });
    render(<CaptionsPanel />);
    expect(screen.queryByRole('combobox', { name: 'Caption language' })).toBeNull();
    patch({ capture: 'listening', captureLang: 'it-IT' });
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Caption language' });
    expect(select.value).toBe('it-IT');
    await userEvent.setup().selectOptions(select, 'fr-FR');
    expect(api.calls).toEqual([{ name: 'setLanguage', args: ['fr-FR'] }]);
  });

  it('a request language the catalogue does not list is still what the select shows', () => {
    patch({ capture: 'listening', captureLang: 'tlh-Latn' });
    render(<CaptionsPanel />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Caption language' }).value).toBe('tlh-Latn');
  });

  it('a refused language change is reported', async () => {
    patch({ capture: 'listening', captureLang: 'it-IT' });
    api.answer = { ok: false, code: 'invalid_language' };
    render(<CaptionsPanel />);
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Caption language' }), 'fr-FR');
    expect(screen.getByRole('alert').textContent).toBe('Choose a language from the list.');
  });

  it('"Turn off my captions" stops the local capture', async () => {
    patch({ capture: 'listening', captureLang: 'it-IT' });
    render(<CaptionsPanel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Turn off my captions' }));
    expect(api.calls).toEqual([{ name: 'stopLocal', args: [] }]);
  });

  it('"Stop captions for everyone" is for a presenter-level user while the room is captioned', async () => {
    patch({ running: true });
    const view = render(<CaptionsPanel />);
    expect(screen.queryByRole('button', { name: 'Stop captions for everyone' })).toBeNull(); // a guest
    cleanup();
    resetCaptionsState('presenter');
    setCaptions(api);
    patch({ running: true });
    view.unmount();
    render(<CaptionsPanel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Stop captions for everyone' }));
    expect(api.calls).toEqual([{ name: 'stopForEveryone', args: [] }]);
  });

  it('a refused "stop for everyone" says why', async () => {
    resetCaptionsState('host');
    setCaptions(api);
    patch({ running: true });
    await installErrorTexts({ 'error.rate.limited': 'Too many requests. Slow down and try again.' });
    api.answer = { ok: false, code: 'rate.limited' };
    render(<CaptionsPanel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Stop captions for everyone' }));
    expect(screen.getByRole('alert').textContent).toBe('Too many requests. Slow down and try again.');
  });

  it('the requester sees how many have accepted and declined', () => {
    patch({ running: true, consents: { a: true, b: true, c: false } });
    render(<CaptionsPanel />);
    expect(screen.getByText('2 accepted, 1 declined')).toBeTruthy();
  });
});

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';
import { resetI18n } from '../../i18n';
import { announcer } from '../../ui/announcer';
import { insertEmoji } from './insertEmoji';
import { NameField } from './NameField';

afterEach(() => {
  cleanup();
  resetI18n();
  announcer.clear();
});

describe('insertEmoji', () => {
  it('replaces the selection, clamps odd indexes and reports where the caret goes', () => {
    expect(insertEmoji('Ada', '😀', 3, 3)).toEqual({ value: 'Ada😀', caret: 5 });
    expect(insertEmoji('Ada', '😀', 0, 0)).toEqual({ value: '😀Ada', caret: 2 });
    expect(insertEmoji('Ada Lovelace', '🚀', 4, 12)).toEqual({ value: 'Ada 🚀', caret: 6 });
    expect(insertEmoji('Ada', '🚀', 99, -5)).toEqual({ value: '🚀', caret: 2 }); // reversed and out of range: the whole text is the selection
  });

  it('counts code points like the server: an emoji that fits by code points is accepted, one more is not', () => {
    const almost = 'a'.repeat(DisplayNameMaxLen - 1);
    expect(insertEmoji(almost, '😀', almost.length, almost.length)?.value).toBe(almost + '😀'); // 64 code points, 65 UTF-16 units
    expect(insertEmoji('a'.repeat(DisplayNameMaxLen), '😀', DisplayNameMaxLen, DisplayNameMaxLen)).toBeNull();
    expect(insertEmoji('a'.repeat(DisplayNameMaxLen), '😀', 0, 1)?.value).toHaveLength(DisplayNameMaxLen + 1); // replacing a character keeps the count
  });
});

function Harness({ initial = '', locked = false }: { initial?: string; locked?: boolean }) {
  const [name, setName] = useState(initial);
  return <NameField value={name} onChange={setName} locked={locked} />;
}

describe('NameField emoji button (username emoji picker)', () => {
  it('opens the emoji grid of the chat and puts the pick at the caret of the name', async () => {
    render(<Harness initial="Ada Lovelace" />);
    const input = screen.getByRole<HTMLInputElement>('textbox');
    input.focus();
    input.setSelectionRange(3, 3);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    await userEvent.click(await screen.findByRole('button', { name: '😀' }));
    expect(input.value).toBe('Ada😀 Lovelace');
    expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull(); // closed after the pick
    await waitFor(() => {
      expect(document.activeElement).toBe(input);
    });
    expect(input.selectionStart).toBe(5); // right after the emoji (2 UTF-16 units)
  });

  it('is a toggle with aria-pressed; Escape closes it (from the button or from inside the grid) and returns focus to the field', async () => {
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'Insert an emoji' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await screen.findByRole('group', { name: 'Emoji' });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
    await userEvent.click(button);
    (await screen.findByRole('button', { name: '😀' })).focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('a name that is full refuses the emoji out loud and keeps the picker open', async () => {
    const full = 'a'.repeat(DisplayNameMaxLen);
    render(<Harness initial={full} />);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    await userEvent.click(await screen.findByRole('button', { name: '😀' }));
    expect((screen.getByRole<HTMLInputElement>('textbox')).value).toBe(full);
    expect(announcer.getSnapshot().assertive.message).toBe('The name is too long for another emoji.');
    expect(screen.getByRole('group', { name: 'Emoji' })).toBeTruthy();
  });

  it('the name field is still found by its label alone: the emoji button does not carry the words "Your name"', () => {
    render(<Harness />);
    expect(screen.getAllByLabelText(/your name/i)).toHaveLength(1); // Playwright's getByLabel is a case-insensitive substring match
  });

  it('the name input is not text for an in-page translator', () => {
    render(<Harness initial="Ada" />);
    expect(screen.getByRole('textbox').getAttribute('translate')).toBe('no');
  });

  it('a verified (locked) name has no emoji button', () => {
    render(<Harness initial="Ada" locked />);
    expect(screen.queryByRole('button', { name: 'Insert an emoji' })).toBeNull();
  });

  it('the emoji is plain text in the field value, never markup', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    await act(async () => {
      await userEvent.click(await screen.findByRole('button', { name: '😀' }));
    });
    expect((screen.getByRole<HTMLInputElement>('textbox')).value).toBe('😀');
  });
});

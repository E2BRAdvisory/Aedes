// P5-T10: the form of a new poll (the hub rules mirrored client-side, limits from the server, errors, focus).
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toastQueue } from '../../ui/toastQueue';
import { PollForm } from './PollForm';
import { loadEnglish, mockPolls, resetPollsState, seedRoom, toastTexts } from './testing';

beforeEach(async () => {
  resetPollsState();
  await loadEnglish();
  seedRoom('guest');
});
afterEach(() => {
  cleanup();
  resetPollsState();
});

const optionFields = (): HTMLInputElement[] => screen.getAllByRole<HTMLInputElement>('textbox', { name: /^Option \d+$/ });

describe('PollForm: fields', () => {
  it('opens with the question focused and two empty options', () => {
    render(<PollForm api={mockPolls()} />);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Question' }));
    expect(optionFields()).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Remove option/ })).toBeNull(); // two is the minimum
  });

  it('the fields carry the protocol length limits (300 for the question, 120 for an option)', () => {
    render(<PollForm api={mockPolls()} />);
    expect(screen.getByRole('textbox', { name: 'Question' }).getAttribute('maxlength')).toBe('300');
    expect(optionFields()[0]?.getAttribute('maxlength')).toBe('120');
  });

  it('"Add option" adds a field and moves the focus to it, up to the limit the server announced', async () => {
    seedRoom('guest', { pollMaxOptions: 4 });
    const user = userEvent.setup();
    render(<PollForm api={mockPolls()} />);
    await user.click(screen.getByRole('button', { name: 'Add option' }));
    expect(optionFields()).toHaveLength(3);
    expect(document.activeElement).toBe(optionFields()[2]);
    await user.click(screen.getByRole('button', { name: 'Add option' }));
    expect(optionFields()).toHaveLength(4);
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'Add option' });
    expect(add.disabled).toBe(true);
    expect(screen.getByText('Up to 4 options.')).toBeTruthy();
  });

  it('removing an option keeps the typed text of the others and moves the focus to a neighbour', async () => {
    const user = userEvent.setup();
    render(<PollForm api={mockPolls()} />);
    await user.click(screen.getByRole('button', { name: 'Add option' }));
    const [a, b, c] = optionFields() as [HTMLInputElement, HTMLInputElement, HTMLInputElement];
    await user.type(a, 'one');
    await user.type(b, 'two');
    await user.type(c, 'three');
    await user.click(screen.getByRole('button', { name: 'Remove option 2' }));
    expect(optionFields().map((f) => f.value)).toEqual(['one', 'three']);
    expect(document.activeElement).toBe(optionFields()[1]);
    expect(screen.queryByRole('button', { name: /^Remove option/ })).toBeNull();
  });
});

describe('PollForm: the rules of the hub, before anything is sent', () => {
  it('flags an option that repeats an earlier one (case-insensitive) while typing, and says it counts once', async () => {
    const user = userEvent.setup();
    render(<PollForm api={mockPolls()} />);
    await user.type(optionFields()[0] as HTMLElement, 'Pizza');
    await user.type(optionFields()[1] as HTMLElement, 'pizza');
    expect(screen.getByText('Same as option 1: it counts once.')).toBeTruthy();
    expect(optionFields()[1]?.getAttribute('aria-invalid')).toBe('true');
    expect(optionFields()[1]?.getAttribute('aria-describedby')).not.toBeNull();
    expect(optionFields()[0]?.getAttribute('aria-invalid')).toBe('false');
  });

  it('an empty question is refused on submit: nothing is sent, the message is read out and the question gets the focus', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollForm api={api} />);
    await user.type(optionFields()[0] as HTMLElement, 'a');
    await user.type(optionFields()[1] as HTMLElement, 'b');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    expect(api.create).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Enter a question for the poll.');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Question' }));
    expect(screen.getByRole('textbox', { name: 'Question' }).getAttribute('aria-invalid')).toBe('true');
  });

  it('two entries that are the same option are refused like the hub does: fewer than two different options, nothing sent, focus on the offender', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollForm api={api} />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Lunch?');
    await user.type(optionFields()[0] as HTMLElement, 'Pizza');
    await user.type(optionFields()[1] as HTMLElement, ' PIZZA ');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    expect(api.create).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Add at least 2 different options.');
    expect(document.activeElement).toBe(optionFields()[1]);
  });

  it('the option error is not shown before the first submit', async () => {
    const user = userEvent.setup();
    render(<PollForm api={mockPolls()} />);
    await user.type(optionFields()[0] as HTMLElement, 'only');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PollForm: creating', () => {
  it('sends the question, the options as typed (the controller cleans them) and the anonymous flag; success toasts and calls onCreated', async () => {
    const api = mockPolls({ create: { ok: true, pollId: 'p9' } });
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<PollForm api={api} onCreated={onCreated} />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Lunch?');
    await user.type(optionFields()[0] as HTMLElement, 'Pizza');
    await user.type(optionFields()[1] as HTMLElement, 'Pasta');
    await user.click(screen.getByRole('switch', { name: 'Anonymous: voters are not shown' }));
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('p9');
    });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith({ question: 'Lunch?', options: ['Pizza', 'Pasta'], anonymous: true });
    expect(toastTexts()).toEqual(['Poll created']);
  });

  it('Enter in a field submits; a second submit while the first is in flight sends nothing more', async () => {
    let release: (v: { ok: true; pollId: string }) => void = () => undefined;
    const api = mockPolls();
    api.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<PollForm api={api} />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Q');
    await user.type(optionFields()[0] as HTMLElement, 'a');
    await user.type(optionFields()[1] as HTMLElement, 'b{Enter}');
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    expect(api.create).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ ok: true, pollId: 'p' });
      await Promise.resolve();
    });
  });

  it('a refusal of the hub is shown inline and as a toast with the text of the error code; the typed text stays and the form can be sent again', async () => {
    const api = mockPolls({ create: { ok: false, code: 'poll.limit_reached' } });
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<PollForm api={api} onCreated={onCreated} />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Q');
    await user.type(optionFields()[0] as HTMLElement, 'a');
    await user.type(optionFields()[1] as HTMLElement, 'b');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('The maximum number of polls has been reached.');
    });
    expect(toastTexts()).toEqual(['The maximum number of polls has been reached.']);
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Question' }).value).toBe('Q');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create poll' }).getAttribute('aria-busy')).toBeNull();
    // typing again clears the error
    await user.type(screen.getByRole('textbox', { name: 'Question' }), '?');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a form closed while the request is in flight: the result is still reported, nothing is set on the gone form', async () => {
    let release: (v: { ok: false; code: string }) => void = () => undefined;
    const api = mockPolls();
    api.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const { unmount } = render(<PollForm api={api} />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Q');
    await user.type(optionFields()[0] as HTMLElement, 'a');
    await user.type(optionFields()[1] as HTMLElement, 'b');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    unmount();
    await act(async () => {
      release({ ok: false, code: 'poll.not_found' });
      await Promise.resolve();
    });
    expect(toastTexts()).toEqual(['This poll no longer exists.']);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    toastQueue.clear();
  });

  it('Cancel calls onCancel', async () => {
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(<PollForm api={mockPolls()} onCancel={onCancel} />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

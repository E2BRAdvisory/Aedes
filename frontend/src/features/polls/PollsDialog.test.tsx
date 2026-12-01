// P5-T10: the polls modal (opens from uiStore, feature flag, Escape, lifetime).
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { PANEL_POLLS } from './panel';
import { PollsDialog } from './PollsDialog';
import { loadEnglish, mockPolls, pollView, resetPollsState, seedRoom } from './testing';

beforeEach(async () => {
  resetPollsState();
  await loadEnglish();
  seedRoom('guest');
});
afterEach(() => {
  cleanup();
  resetPollsState();
});

const openPanel = (): void => {
  act(() => {
    uiStore.getState().open(PANEL_POLLS);
  });
};

describe('PollsDialog', () => {
  it('renders nothing until the panel is opened', () => {
    const { container } = render(<PollsDialog api={mockPolls()} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens as a modal titled Polls with the panel inside, and shows the polls of the room', () => {
    act(() => {
      collabStore.getState().setPolls([pollView(1)]);
    });
    render(<PollsDialog api={mockPolls()} />);
    openPanel();
    const dialog = screen.getByRole('dialog', { name: 'Polls' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.querySelector('article')).not.toBeNull();
  });

  it('Escape and the close button close it', async () => {
    const user = userEvent.setup();
    render(<PollsDialog api={mockPolls()} />);
    openPanel();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uiStore.getState().panels).not.toContain(PANEL_POLLS);
    openPanel();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not open while the server has polls off (or has not said yet)', () => {
    const w = roomStore.getState().serverInfo;
    roomStore.setState({ serverInfo: w === null ? null : { ...w, features: { ...w.features, polls: false } } });
    render(<PollsDialog api={mockPolls()} />);
    openPanel();
    expect(screen.queryByRole('dialog')).toBeNull();
    roomStore.setState({ serverInfo: null });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaving the room (unmount) closes the panel so that the next room does not open with it', () => {
    const { unmount } = render(<PollsDialog api={mockPolls()} />);
    openPanel();
    expect(uiStore.getState().panels).toContain(PANEL_POLLS);
    unmount();
    expect(uiStore.getState().panels).not.toContain(PANEL_POLLS);
  });
});

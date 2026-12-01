import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { useAdmissionNotice } from './admission';
import { resetLobbyState } from './testing';

const play = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));
vi.mock('../../ui/sounds', () => ({ playSound: play }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ slug = 'sala' }: { slug?: string }) {
  useAdmissionNotice(slug);
  return null;
}

let hidden = false;
const setHidden = (value: boolean): void => {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
};
const connect = (c: 'lobby' | 'joined' | 'resuming' | 'denied' | 'ended' | 'connecting'): void => {
  act(() => {
    roomStore.getState().setConnection(c);
  });
};

beforeEach(() => {
  resetLobbyState();
  play.mockClear();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  document.title = 'sala';
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.restoreAllMocks();
});

describe('useAdmissionNotice', () => {
  it('a waiting participant who is let in hears a sound; a visible tab keeps its title', () => {
    connect('lobby');
    render(<Probe />);
    connect('joined');
    expect(play).toHaveBeenCalledWith('join');
    expect(document.title).toBe('sala');
  });

  it('a join that never went through the lobby makes no sound', () => {
    connect('connecting');
    render(<Probe />);
    connect('joined');
    expect(play).not.toHaveBeenCalled();
  });

  it('admitted while the tab is in the background: sound and a title that says so, back to normal when the tab is shown', () => {
    connect('lobby');
    render(<Probe />);
    hidden = true;
    connect('joined');
    expect(play).toHaveBeenCalledTimes(1);
    expect(document.title).toBe('You were let in · sala');
    setHidden(true); // still hidden: nothing changes
    expect(document.title).toBe('You were let in · sala');
    setHidden(false);
    expect(document.title).toBe('sala');
  });

  it('a reconnection while waiting does not hide the admission that comes with the resume', () => {
    connect('lobby');
    render(<Probe />);
    connect('resuming');
    connect('joined');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('a rejection ends the wait: a later join is a fresh one with no sound', () => {
    connect('lobby');
    render(<Probe />);
    connect('denied');
    connect('connecting');
    connect('joined');
    expect(play).not.toHaveBeenCalled();
  });

  it('only one notice per admission, and none for a resume of the room afterwards', () => {
    connect('lobby');
    render(<Probe />);
    connect('joined');
    connect('resuming');
    connect('joined');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('leaving the page while the title is changed restores it and removes the listener', () => {
    connect('lobby');
    const { unmount } = render(<Probe />);
    hidden = true;
    connect('joined');
    expect(document.title).toBe('You were let in · sala');
    const remove = vi.spyOn(document, 'removeEventListener');
    unmount();
    expect(document.title).toBe('sala');
    expect(remove.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true);
    setHidden(false);
    expect(document.title).toBe('sala');
  });
});

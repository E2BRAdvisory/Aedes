// P5-T09: the settings card (same form as the dialog, state of the room player, server switch).
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { loadEnglish, mockPlayer, resetPlayerState, seedPeers, toastTexts, type MockedPlayer } from '../player/testing';
import { VideoShare } from './VideoShare';

const URL_A = 'https://cdn.example.org/a.mp4';
let api: MockedPlayer;

beforeEach(async () => {
  resetPlayerState();
  await loadEnglish();
  seedPeers('bob');
  api = mockPlayer();
});
afterEach(() => {
  cleanup();
  resetPlayerState();
});

describe('VideoShare', () => {
  it('is a labelled section with the form; sharing goes through the player commands', async () => {
    render(<VideoShare api={api} />);
    expect(screen.getByRole('region', { name: 'Share a video' })).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Video or audio link'), URL_A);
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(api.open).toHaveBeenCalledWith(URL_A, undefined);
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Video shared with the room']);
    });
  });

  it('shows the state of the room player with a button that closes it for everybody', async () => {
    render(<VideoShare api={api} />);
    expect(screen.queryByText('A video is playing in the room.')).toBeNull();
    act(() => {
      collabStore.getState().setPlayer(URL_A, 'bob', 'room');
    });
    expect(screen.getByText('A video is playing in the room.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Close for everyone' }));
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it('what was shared with this participant alone is not room state: no close-for-everyone here', () => {
    collabStore.getState().setPlayer(URL_A, 'bob', 'private');
    render(<VideoShare api={api} />);
    expect(screen.queryByText('A video is playing in the room.')).toBeNull();
  });

  it('a refused close is a toast and the button comes back', async () => {
    api.close.mockResolvedValue({ ok: false, code: 'rate.limited' });
    collabStore.getState().setPlayer(URL_A, 'bob', 'room');
    render(<VideoShare api={api} />);
    await userEvent.click(screen.getByRole('button', { name: 'Close for everyone' }));
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(1);
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Close for everyone' }).disabled).toBe(false);
  });

  it('when the server has the player off it says so and offers nothing', () => {
    roomStore.setState({ serverInfo: { features: { player: false } } as never });
    render(<VideoShare api={api} />);
    expect(screen.getByText('Sharing a video is turned off on this server.')).toBeTruthy();
    expect(screen.queryByLabelText('Video or audio link')).toBeNull();
  });
});

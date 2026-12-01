import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { resetModerationState, seedRoom } from '../../features/moderation/testing';
import type * as whiteboardFeature from '../../features/whiteboard';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { setWhiteboard, type WhiteboardApi } from '../services';
import { Room } from './Room';

// The panel itself (Fabric, lazy) is tested in features/whiteboard; here only whether the room mounts it.
vi.mock('../../features/whiteboard', async (importOriginal) => {
  const actual = await importOriginal<typeof whiteboardFeature>();
  return { ...actual, WhiteboardPanel: () => <div data-testid="wb-panel" /> };
});

beforeEach(() => {
  resetModerationState();
  collabStore.getState().reset();
  roomStore.setState({ serverInfo: { features: { whiteboard: true }, limits: {}, server: {}, identity: {} } as never });
});
afterEach(() => {
  cleanup();
  setWhiteboard(null);
  collabStore.getState().reset();
  resetI18n();
});

const request = { roomId: 'abc-room' } as Parameters<typeof Room>[0]['request'];

function boardWith(action: ReturnType<typeof vi.fn>): WhiteboardApi {
  return { active: true, action } as unknown as WhiteboardApi;
}

describe('Room: whiteboard mount (P5-T06)', () => {
  it('a presenter has the Whiteboard entry in the More menu: it opens the board for everyone, and closes it when it is open', async () => {
    const action = vi.fn(() => Promise.resolve({ ok: true as const, version: 1 }));
    setWhiteboard(boardWith(action));
    seedRoom('host', []);
    render(<Room request={request} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'More' }));
    const item = screen.getByRole('menuitemcheckbox', { name: 'Whiteboard' });
    expect(item.getAttribute('aria-checked')).toBe('false');
    await user.click(item);
    expect(action).toHaveBeenLastCalledWith({ action: 'open' });

    act(() => {
      collabStore.getState().applyWbAction({ open: true });
    });
    if (screen.queryByRole('menuitemcheckbox', { name: 'Whiteboard' }) === null) await user.click(screen.getByRole('button', { name: 'More' })); // the menu may close on a selection
    expect(screen.getByRole('menuitemcheckbox', { name: 'Whiteboard' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Whiteboard' }));
    expect(action).toHaveBeenLastCalledWith({ action: 'close' });
  });

  it('a guest has no entry to open it for everyone, but sees the board when the hub opens it, and not after it closes', () => {
    const action = vi.fn(() => Promise.resolve({ ok: true as const, version: 1 }));
    setWhiteboard(boardWith(action));
    seedRoom('guest', []);
    render(<Room request={request} />);
    expect(screen.queryByTestId('wb-panel')).toBeNull();
    act(() => {
      collabStore.getState().applyWbAction({ open: true });
    });
    expect(screen.getByTestId('wb-panel')).toBeTruthy();
    act(() => {
      collabStore.getState().applyWbAction({ open: false });
    });
    expect(screen.queryByTestId('wb-panel')).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('the guest menu does not list the board; the server feature flag hides it for a presenter too', async () => {
    seedRoom('guest', []);
    const view = render(<Room request={request} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Whiteboard' })).toBeNull();
    await user.keyboard('{Escape}');
    view.unmount();

    roomStore.setState({ serverInfo: { features: { whiteboard: false }, limits: {}, server: {}, identity: {} } as never });
    seedRoom('host', []);
    render(<Room request={request} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Whiteboard' })).toBeNull();
  });

  it('the w shortcut toggles the board for a presenter and does nothing for a guest', async () => {
    const action = vi.fn(() => Promise.resolve({ ok: true as const, version: 1 }));
    setWhiteboard(boardWith(action));
    seedRoom('guest', []);
    const guest = render(<Room request={request} />);
    const user = userEvent.setup();
    await user.keyboard('w');
    expect(action).not.toHaveBeenCalled();
    guest.unmount();

    seedRoom('presenter', []);
    render(<Room request={request} />);
    await user.keyboard('w');
    expect(action).toHaveBeenCalledWith({ action: 'open' });
  });
});

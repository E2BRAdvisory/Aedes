// P5-T30: leaving the room by choice goes to the survey / redirect URLs of the server features, after the exit is done.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { installMediaStubs } from '../../features/spatium/testing';
import { completeLeave, setLeaveRedirectHook, type LeaveEnv } from '../leaveFlow';
import { bootRig, ROOM, settle, type Rig } from '../roomTesting';
import { clavisService, embed, installRoomRuntime, uninstallRoomRuntime } from '../services';
import { Room } from './Room';

const request = { roomId: ROOM, name: 'Ada' };
let stubs: { restore: () => void };

async function mountRoom(): Promise<Rig> {
  const r = bootRig();
  await r.runtime.dispose();
  const installed = installRoomRuntime(r.env);
  const rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

function setLinks(survey: string | null, redirect: string | null): void {
  const info = roomStore.getState().serverInfo;
  if (info === null) throw new Error('no welcome yet');
  act(() => {
    roomStore.setState({
      serverInfo: {
        ...info,
        features: {
          ...info.features,
          survey: survey === null ? { active: false } : { active: true, url: survey },
          redirect: redirect === null ? { active: false } : { active: true, url: redirect },
        },
      },
    });
  });
}

async function clickLeave(r: Rig): Promise<void> {
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  await user.click(screen.getByRole('button', { name: 'Leave room' }));
  await act(async () => {
    await settle(10);
    await r.runtime.whenExited();
    await settle(10);
  });
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  cleanup();
  stubs.restore();
  setLeaveRedirectHook(null);
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Room: leave flow', () => {
  it('in a frame the runtime hands the redirect to the embedding page through the bridge (W15 integration)', async () => {
    const r = await mountRoom();
    setLinks(null, 'https://bye.test/thanks');
    vi.spyOn(embed, 'isFramed').mockReturnValue(true);
    const redirect = vi.spyOn(embed, 'redirect').mockResolvedValue('acknowledged');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(redirect).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
    expect(assign).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
  });

  it('outside a frame the runtime hook declines and this window follows the redirect (W15 integration)', async () => {
    const r = await mountRoom();
    setLinks(null, 'https://bye.test/thanks');
    vi.spyOn(embed, 'isFramed').mockReturnValue(false);
    const redirect = vi.spyOn(embed, 'redirect');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(redirect).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
  });

  it('with a redirect configured, the host-page hook gets the URL only AFTER room.leave went out and the visit was released', async () => {
    const r = await mountRoom();
    setLinks(null, 'https://bye.test/thanks');
    const seen: { leaves: number; phase: string | null }[] = [];
    setLeaveRedirectHook((url) => {
      expect(url).toBe('https://bye.test/thanks');
      seen.push({ leaves: r.frames('room.leave').length, phase: r.runtime.phase() });
      return true;
    });
    await clickLeave(r);
    expect(seen).toEqual([{ leaves: 1, phase: null }]);
    expect(window.location.pathname).toBe('/'); // the iframe page itself goes back to the start
  });

  it('with a redirect and no hook, this window is navigated to it once the exit is done', async () => {
    const r = await mountRoom();
    setLinks(null, 'https://bye.test/thanks');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
  });

  it('survey and redirect: the survey opens in a tab with no opener, the window follows the redirect', async () => {
    const r = await mountRoom();
    setLinks('https://survey.test/f', 'https://bye.test/thanks');
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(open).toHaveBeenCalledExactlyOnceWith('https://survey.test/f', '_blank', 'noopener,noreferrer');
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
  });

  it('survey only: this window goes to the survey', async () => {
    const r = await mountRoom();
    setLinks('https://survey.test/f', null);
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://survey.test/f');
  });

  it('nothing configured: back to the start page as before', async () => {
    const r = await mountRoom();
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(assign).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
    expect(r.frames('room.leave')).toHaveLength(1);
  });

  it('an unsafe URL from the server is ignored', async () => {
    const r = await mountRoom();
    setLinks('javascript:alert(1)', 'https://user:pw@bye.test/');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await clickLeave(r);
    expect(assign).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
  });

  it('while the exit runs before a redirect, a waiting page replaces the room, with a heading, a status and an announcement', async () => {
    await mountRoom();
    setLinks(null, 'https://bye.test/thanks');
    let finish: () => void = () => undefined;
    const exited = new Promise<void>((r) => {
      finish = r;
    });
    const assign = vi.fn();
    const env: LeaveEnv = {
      exited: () => exited,
      assign,
      openTab: vi.fn(),
      location: () => window.location.pathname + window.location.search,
      setTimeout: () => 'h',
      clearTimeout: () => undefined,
    };
    act(() => {
      void completeLeave(env);
    });
    expect(screen.getByTestId('leaving-wait')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Leaving the room…' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
    expect(screen.getByRole('status').textContent).toContain('Saving your session');
    expect(screen.queryByRole('toolbar', { name: 'Call controls' })).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    await act(async () => {
      finish();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
    expect(screen.queryByTestId('leaving-wait')).toBeNull();
  });

  it('Limen shows the session timer, and the time-limit badge once the server starts a limit', async () => {
    await mountRoom();
    expect(screen.getByRole('timer', { name: 'Time in the room' })).toBeTruthy();
    expect(screen.queryByTestId('time-limit-badge')).toBeNull();
    act(() => {
      roomStore.setState({ timeLimit: { endsAt: Date.now() + 600_000, graceUntil: null } });
    });
    expect(screen.getByTestId('time-limit-badge')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share invite' })).toBeTruthy();
  });
});

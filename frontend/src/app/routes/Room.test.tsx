// P4-T19: the room page over the real runtime (signaling client, mesh engine, local media) with fakes at the edges.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { clavisService, getRecording, installRoomRuntime, uninstallRoomRuntime } from '../services';
import { getJoinToken, setJoinToken } from '../joinToken';
import { OTHER_PEER, roomJoinedPayload } from '../../core/signaling/testing/MockSignalingBus';
import { bootRig, otherPeer, ROOM, settle, TS, type Rig } from '../roomTesting';
import * as editorFeature from '../../features/editor';
import { installMediaStubs } from '../../features/spatium/testing';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let rig: Rig | null = null;

/** Boots the fakes, then installs a runtime built on the SAME environment (the page installs it in `main.tsx`). */
async function mountRoom(ui: React.ReactElement): Promise<Rig> {
  const r = bootRig();
  await r.runtime.dispose(); // the rig's own runtime is not the one under test: reuse its server, PeerConnections and devices
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(ui);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

let stubs: { restore: () => void };
beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  cleanup();
  stubs.restore();
  await uninstallRoomRuntime();
  rig = null;
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: the page over the runtime', () => {
  it('under StrictMode (mount, cleanup, mount) there is one client, one join, and no leave', async () => {
    const r = await mountRoom(
      <StrictMode>
        <Room request={request} />
      </StrictMode>,
    );
    expect(r.mock.mints).toHaveLength(1);
    expect(r.mock.sockets).toHaveLength(1);
    expect(r.frames('room.join')).toHaveLength(1);
    expect(r.frames('room.leave')).toHaveLength(0);
    expect(r.runtime.phase()).toBe('joined');
    expect(screen.getByRole('main', { name: 'Participants' })).toBeTruthy();
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('mounts the four zones with the real components: Limen, Spatium (a tile per peer), Instrumenta, Tabularium', async () => {
    await mountRoom(<Room request={request} />);
    expect(screen.getByRole('banner')).toBeTruthy(); // Limen
    expect(screen.getByRole('region', { name: 'Participants' })).toBeTruthy(); // Spatium
    expect(document.querySelectorAll('[data-sp-tile]').length).toBeGreaterThanOrEqual(2); // own tile + the listed peer
    expect(document.querySelector(`[data-tile-id^="${OTHER_PEER}"]`)).not.toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Call controls' })).toBeTruthy(); // Instrumenta
    expect(document.querySelector('.ae-room__tabularium .ae-tabularium')).not.toBeNull(); // Tabularium
    expect(document.activeElement?.id).toBe('main'); // focus goes to the room when it opens
  });

  it('unmounting the page (route change) leaves the room cleanly: PeerConnections closed, tracks stopped, listeners gone', async () => {
    const r = await mountRoom(<Room request={request} />);
    await act(async () => {
      await r.runtime.prejoinMedia.startCam();
    });
    expect(r.devices.liveTracks().length).toBe(1);
    expect(r.pcs.created.length).toBeGreaterThan(0);
    cleanup(); // the route changes while the pair is still negotiating
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(r.devices.liveTracks()).toHaveLength(0);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(r.runtime.phase()).toBeNull();
  });

  it('the dock Leave button leaves through the facade and goes to the start page', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = await mountRoom(<Room request={request} />);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(window.location.pathname).toBe('/');
  });

  it('shows the reconnection banner, and the server-restart banner with the announced delay, while the media pairs stay', async () => {
    const r = await mountRoom(<Room request={request} />);
    act(() => {
      r.mock.socket.serverClose(1006);
    });
    expect(document.body.textContent).toContain('Connection to the server lost');
    await act(async () => {
      await settle(2000);
    });
    expect(document.body.textContent).not.toContain('Connection to the server lost'); // resumed
    act(() => {
      r.mock.push(r.mock.socket, 'session.shutdown', { reason: 'restart', message: 'x', reconnectAfterMs: 3000 });
    });
    expect(document.body.textContent).toContain('The server is restarting');
    expect(document.body.textContent).toContain('in about 3 s');
  });

  it('lobby: waits on its own screen (with a way out), then the admission opens the room', async () => {
    const r = bootRig();
    await r.runtime.dispose();
    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'lobby.waiting', { position: 1, since: TS }, { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    installRoomRuntime(r.env);
    render(<Room request={request} />);
    await act(async () => {
      await settle(100);
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Waiting for the host' })).toBeTruthy();
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(roomStore.getState().connection).toBe('lobby');
    await act(async () => {
      r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()] }), { roomId: ROOM });
      await settle(10);
    });
    expect(screen.getByRole('toolbar', { name: 'Call controls' })).toBeTruthy();
    expect(r.frames('room.join')).toHaveLength(1);
  });

  it('kicked: the end screen replaces the room and the camera is released', async () => {
    const r = await mountRoom(<Room request={request} />);
    await act(async () => {
      await r.runtime.prejoinMedia.startCam();
    });
    act(() => {
      r.mock.push(r.mock.socket, 'session.kicked', { kind: 'kick', banned: false }, { roomId: ROOM });
      r.mock.socket.serverClose(4004);
    });
    await act(async () => {
      await settle(10);
    });
    expect(screen.getByRole('heading', { level: 1, name: 'You were removed from the room' })).toBeTruthy();
    expect(r.devices.liveTracks()).toHaveLength(0);
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('the More menu opens the settings dialog and the network panel (the panels of the features are mounted)', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mountRoom(<Room request={request} />);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Network' }));
    expect(screen.getByRole('dialog', { name: 'Network' })).toBeTruthy();
  });

  it('StrictMode keeps the join token of the visit (it is released by the real exit, not by the cleanup of the effect)', async () => {
    setJoinToken(ROOM, 'jwt-abc');
    await mountRoom(
      <StrictMode>
        <Room request={request} />
      </StrictMode>,
    );
    expect(getJoinToken(ROOM)).toBe('jwt-abc');
    cleanup();
    await act(async () => {
      await settle(10);
    });
    expect(getJoinToken(ROOM)).toBeUndefined(); // the exit released it
  });

  it('the record shortcut toggles the recording through the facade', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mountRoom(<Room request={request} />);
    const toggle = vi.spyOn(getRecording(), 'toggle').mockResolvedValue(undefined);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.keyboard('r');
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('leaving as the last holder of the shared document asks to save first; the exit continues from the prompt', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(editorFeature.needsSavePrompt).mockReturnValue(true);
    window.history.pushState(null, '', `/join/${ROOM}`);
    const r = await mountRoom(<Room request={request} />);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    expect(screen.getByRole('alertdialog', { name: 'Save the shared document?' })).toBeTruthy();
    expect(r.frames('room.leave')).toHaveLength(0);
    expect(r.runtime.phase()).toBe('joined');
    expect(window.location.pathname).not.toBe('/'); // not navigated away behind the prompt
    await user.click(screen.getByRole('button', { name: 'Stay in the room' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(r.runtime.phase()).toBe('joined');
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    await user.click(screen.getByRole('button', { name: 'Leave without saving' }));
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(window.location.pathname).toBe('/');
  });
});

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setViewCommands } from '../../app/services';
import { resetI18n } from '../../i18n';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { viewStore } from '../../store/viewStore';
import { announcer } from '../../ui';
import { Grid } from './Grid';
import { fakeStream, installMediaStubs } from './testing';
import { useTileViewMenuItems } from './TileViewMenu';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let stubs: ReturnType<typeof installMediaStubs>;

beforeEach(() => {
  stubs = installMediaStubs();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 1600, height: 900, x: 0, y: 0, top: 0, left: 0, right: 1600, bottom: 900, toJSON: () => ({}) }));
  peersStore.getState().reset();
  mediaStore.getState().reset();
  uiStore.getState().resetRoom();
  uiStore.getState().setLayout({ mobile: false });
  settingsStore.getState().resetAll();
  settingsStore.getState().set('participantView', 'auto');
  viewStore.getState().resetRoom();
  setViewCommands(null);
  announcer.clear();
});
afterEach(() => {
  cleanup();
  resetI18n();
  stubs.restore();
  setViewCommands(null);
});

function Harness() {
  const items = useTileViewMenuItems();
  return <Grid tileMenuItems={items} />;
}

const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };

function join(others: string[]): void {
  peersStore.getState().setPeers(
    peerInfo('self', { displayName: 'Me' }),
    others.map((id, i) => peerInfo(id, { displayName: `Peer ${id}`, joinedAt: 10 + i, media })),
  );
}

/** Peer `a` with a live camera and a shared screen. */
function shareWithCamera(): void {
  act(() => {
    peersStore.getState().setPeerStream('a', 'cam', fakeStream('cam-a'));
    peersStore.getState().setPeerStream('a', 'screen', fakeStream('scr-a'));
    peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
  });
}

const root = () => screen.getByTestId('sp-root');
const tile = (id: string) => document.querySelector<HTMLElement>(`[data-tile-id="${id}"]`);
const openMenu = async (name: string) => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: `Actions for ${name}` }));
  return user;
};

describe('Spatium Grid: focus mode', () => {
  it('shows the focused tile alone on the stage, Escape leaves the mode', async () => {
    join(['a', 'b']);
    render(<Harness />);
    const user = await openMenu('Peer b');
    await user.click(screen.getByRole('menuitem', { name: 'Focus on this tile' }));
    expect(root().dataset['mode']).toBe('stage');
    expect(root().dataset['focus']).toBe('true');
    expect(root().querySelector('.sp-stage [data-tile-id="b:cam"]')).not.toBeNull();
    expect(root().querySelector('.sp-strip')).toBeNull();
    expect(root().querySelectorAll('[data-sp-tile]')).toHaveLength(1);
    tile('b:cam')?.focus();
    await user.keyboard('{Escape}');
    expect(root().dataset['mode']).toBe('grid');
    expect(root().querySelectorAll('[data-sp-tile]')).toHaveLength(3);
    expect(viewStore.getState().focusedTile).toBeNull();
  });

  it('falls back to the grid, without errors, when the focused peer leaves', () => {
    join(['a', 'b']);
    render(<Harness />);
    act(() => {
      viewStore.getState().focus('b:cam');
    });
    expect(root().dataset['focus']).toBe('true');
    act(() => {
      peersStore.getState().removePeer('b');
    });
    expect(root().dataset['mode']).toBe('grid');
    expect(root().dataset['focus']).toBe('false');
    expect(viewStore.getState().focusedTile).toBeNull();
    expect(root().querySelectorAll('[data-sp-tile]')).toHaveLength(2);
  });

  it('falls back to the grid when the pinned peer leaves and drops that peer zoom', () => {
    join(['a', 'b']);
    render(<Harness />);
    act(() => {
      uiStore.getState().pin('b:cam');
      viewStore.getState().setZoom('b:cam', 3);
    });
    expect(root().dataset['mode']).toBe('stage');
    act(() => {
      peersStore.getState().removePeer('b');
    });
    expect(root().dataset['mode']).toBe('grid');
    expect(uiStore.getState().pinnedTile).toBeNull();
    expect(viewStore.getState().zoom).toEqual({});
  });

  it('resets the per-session view state when the grid unmounts', () => {
    join(['a']);
    const { unmount } = render(<Harness />);
    act(() => {
      viewStore.getState().setHideSelf(true);
      viewStore.getState().setPipCorner('tl');
    });
    unmount();
    expect(viewStore.getState()).toMatchObject({ hideSelf: false, pipCorner: 'br', focusedTile: null });
  });
});

describe('Spatium Grid: hide me', () => {
  it('removes the own camera tile and brings it back with the Show my tile button', async () => {
    join(['a']);
    render(<Harness />);
    const user = await openMenu('Me');
    await user.click(screen.getByRole('menuitem', { name: 'Hide my tile' }));
    expect(tile('self:cam')).toBeNull();
    expect(tile('a:cam')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show my tile' }));
    expect(tile('self:cam')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Show my tile' })).toBeNull();
  });

  it('keeps the own screen share visible while the camera tile is hidden', () => {
    join(['a']);
    render(<Harness />);
    act(() => {
      mediaStore.getState().setLocalTrack('screen', fakeStream('mine'), true);
      viewStore.getState().setHideSelf(true);
    });
    expect(tile('self:cam')).toBeNull();
    expect(tile('self:screen')).not.toBeNull();
  });
});

describe('Spatium Grid: screen + camera', () => {
  it('floats the sharer camera over the screen by default, with the others in the strip', () => {
    join(['a', 'b']);
    render(<Harness />);
    shareWithCamera();
    expect(screen.getByTestId('sp-pip-stage')).toBeTruthy();
    expect(screen.getByTestId('sp-pip').querySelector('[data-tile-id="a:cam"]')).not.toBeNull();
    expect(root().querySelector('.sp-stage [data-tile-id="a:screen"]')).not.toBeNull();
    expect([...root().querySelectorAll('.sp-strip [data-sp-tile]')].map((e) => e.getAttribute('data-tile-id'))).toEqual(['self:cam', 'b:cam']);
  });

  it('shows screen and camera side by side in split mode and as separate tiles in separate mode', () => {
    join(['a']);
    render(<Harness />);
    shareWithCamera();
    act(() => {
      settingsStore.getState().set('screenCameraLayout', 'side');
    });
    expect(screen.queryByTestId('sp-pip-stage')).toBeNull();
    expect(screen.getByTestId('sp-split').querySelector('[data-tile-id="a:cam"]')).not.toBeNull();
    act(() => {
      settingsStore.getState().set('screenCameraLayout', 'stack');
    });
    expect(screen.queryByTestId('sp-split')).toBeNull();
    expect(root().querySelector('.sp-strip [data-tile-id="a:cam"]')).not.toBeNull();
  });

  it('leaves a camera that is off in the strip instead of floating an avatar', () => {
    join(['a']);
    render(<Harness />);
    act(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('scr-a'));
      peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    expect(screen.queryByTestId('sp-pip-stage')).toBeNull();
    expect(root().querySelector('.sp-strip [data-tile-id="a:cam"]')).not.toBeNull();
  });

  it('uses the mobile screen stage with a thumbnail strip that includes the camera', () => {
    join(['a', 'b']);
    uiStore.getState().setLayout({ mobile: true });
    render(<Harness />);
    shareWithCamera();
    const stage = screen.getByTestId('sp-screen-stage');
    expect(stage.querySelector('.sp-screen-stage__main [data-tile-id="a:screen"]')).not.toBeNull();
    expect(screen.queryByTestId('sp-pip-stage')).toBeNull();
    const thumbs = within(screen.getByRole('group', { name: 'Participants' }));
    expect(thumbs.getAllByRole('group').map((e) => e.getAttribute('data-tile-id'))).toEqual(['self:cam', 'a:cam', 'b:cam']);
  });

  it('ends the screen layout cleanly when the sharer leaves', () => {
    join(['a', 'b']);
    render(<Harness />);
    shareWithCamera();
    act(() => {
      peersStore.getState().removePeer('a');
    });
    expect(screen.queryByTestId('sp-pip-stage')).toBeNull();
    expect(root().dataset['mode']).toBe('grid');
  });
});

describe('Spatium Grid: tile controls', () => {
  it('zooms a tile from its menu, shows the reset chip and goes back to the fitted view', async () => {
    join(['a']);
    render(<Harness />);
    const user = await openMenu('Peer a');
    await user.click(screen.getByRole('menuitem', { name: 'Zoom in' }));
    await user.click(screen.getByRole('menuitem', { name: 'Zoom in' }));
    await user.keyboard('{Escape}');
    expect(tile('a:cam')?.style.getPropertyValue('--sp-zoom')).toBe('1.56');
    await user.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(tile('a:cam')?.style.getPropertyValue('--sp-zoom')).toBe('');
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).toBeNull();
  });

  it('applies the remote volume to the audio element of that peer only', async () => {
    join(['a', 'b']);
    act(() => {
      peersStore.getState().setPeerStream('a', 'mic', fakeStream('mic-a', 1));
      peersStore.getState().setPeerStream('b', 'mic', fakeStream('mic-b', 1));
    });
    render(<Harness />);
    const user = await openMenu('Peer a');
    const slider = screen.getByRole('slider', { name: 'Volume' });
    expect(user).toBeDefined();
    fireEvent.change(slider, { target: { value: '90' } });
    const volumes = screen.getAllByTestId('sp-audio').map((el) => (el as HTMLAudioElement).volume);
    expect(volumes.slice().sort()).toEqual([0.9, 1]);
    expect(peersStore.getState().peers.get('a')?.localVolume).toBe(0.9);
  });

  it('mirrors the own video from the preference and blurs it on request, publishing the privacy status', async () => {
    const setPrivacy = vi.fn(() => Promise.resolve());
    setViewCommands({ setPrivacy });
    join(['a']);
    render(<Harness />);
    const own = () => tile('self:cam')?.querySelector('video');
    expect(own()?.classList.contains('sp-video--mirror')).toBe(true);
    const user = await openMenu('Me');
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Mirror my video' }));
    expect(own()?.classList.contains('sp-video--mirror')).toBe(false);
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Blur my video for others' }));
    expect(own()?.classList.contains('sp-video--privacy')).toBe(true);
    expect(setPrivacy).toHaveBeenCalledWith(true);
  });

  it('renders the blur of a remote peer from its published status', () => {
    join(['a']);
    render(<Harness />);
    act(() => {
      peersStore.getState().setPeerStatus('a', { privacy: true });
    });
    expect(tile('a:cam')?.querySelector('video')?.classList.contains('sp-video--privacy')).toBe(true);
  });

  it('changes object-fit and the participant view from the tile menu (persisted preferences)', async () => {
    join(['a']);
    render(<Harness />);
    const user = await openMenu('Peer a');
    await user.click(screen.getByRole('menuitemradio', { name: 'Fit inside the tile' }));
    expect(root().dataset['fit']).toBe('contain');
    expect(settingsStore.getState().videoObjectFit).toBe('contain');
    await openMenu('Peer a');
    await user.click(screen.getByRole('menuitemradio', { name: 'Grid' }));
    expect(settingsStore.getState().participantView).toBe('grid');
  });
});

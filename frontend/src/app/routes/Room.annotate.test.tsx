// P5-T08: the annotations mounted in the room page over the real runtime (tile menu, overlay in the shared-screen tile, engine lifetime).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { OTHER_PEER } from '../../core/signaling/testing/MockSignalingBus';
import { installMediaStubs, fakeStream } from '../../features/spatium/testing';
import { collabStore } from '../../store/collabStore';
import { viewStore } from '../../store/viewStore';
import { tileProbe } from '../../features/spatium/VideoTile';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { peersStore } from '../../store/peersStore';
import { bootRig, ROOM, settle, type Rig } from '../roomTesting';
import { clavisService, getAnnotations, installRoomRuntime, setAnnotations, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let rig: Rig;
let stubs: { restore: () => void };

async function mountRoom(): Promise<Rig> {
  const r = bootRig();
  await r.runtime.dispose();
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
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
  tileProbe.onCommit = null;
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

const screenTile = (): HTMLElement | null => document.querySelector<HTMLElement>(`[data-tile-id="${OTHER_PEER}:screen"]`);

describe('Room: annotations', () => {
  it('a screen tile has the overlay (inside the tile, over its video) and a menu entry; camera tiles have neither', async () => {
    await mountRoom();
    expect(document.querySelector('.ae-annotate')).toBeNull(); // nobody shares
    act(() => {
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    const tile = screenTile();
    expect(tile).not.toBeNull();
    expect(tile?.querySelectorAll('.ae-annotate')).toHaveLength(1);
    expect(document.querySelectorAll('.ae-annotate')).toHaveLength(1); // not on the camera tiles
    const cam = document.querySelector(`[data-tile-id="${OTHER_PEER}:cam"]`);
    expect(cam?.querySelector('.ae-annotate')).toBeNull();
  });

  it('the tile menu starts the mode (the toolbar and the surface appear) and says Stop annotating while it is on', async () => {
    await mountRoom();
    act(() => {
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const tile = screenTile() as HTMLElement;
    await user.click(within(tile).getByRole('button', { name: /^Actions for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Annotate this screen' }));
    expect(collabStore.getState().annotate).toMatchObject({ active: true, ownerPeerId: OTHER_PEER });
    expect(within(tile).getByRole('toolbar')).toBeTruthy();
    await user.click(within(tile).getByRole('button', { name: /^Actions for/ }));
    expect(screen.getByRole('menuitem', { name: 'Stop annotating' })).toBeTruthy(); // not a stale label
  });

  it('the overlay finds the video of ITS tile: the letterbox of the picture is where the surface is placed', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) }),
    );
    await mountRoom();
    act(() => {
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    const tile = screenTile() as HTMLElement;
    const video = tile.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { value: 1600, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 900, configurable: true });
    act(() => {
      video.dispatchEvent(new Event('loadedmetadata'));
      collabStore.getState().setAnnotate({ active: true, ownerPeerId: OTHER_PEER });
    });
    const surface = tile.querySelector<HTMLElement>('.ae-annotate__surface');
    expect(surface?.style.getPropertyValue('--ae-ann-w')).toBe('800px'); // 16:9 in 800x600: 800x450 with bars of 75 above and below
    expect(surface?.style.getPropertyValue('--ae-ann-h')).toBe('450px');
    expect(surface?.style.getPropertyValue('--ae-ann-y')).toBe('75px');
  });

  it('a zoomed tile goes back to 1 when the mode starts and stays there; the pointer and the wheel of the surface never reach the zoom of the tile (P5-T21)', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) }),
    );
    const r = await mountRoom();
    act(() => {
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true });
    });
    const tile = screenTile() as HTMLElement;
    const tileId = tile.getAttribute('data-tile-id') as string;
    const video = tile.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { value: 1600, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 900, configurable: true });
    act(() => {
      video.dispatchEvent(new Event('loadedmetadata'));
      viewStore.getState().setZoom(tileId, 2);
    });
    expect(tile.style.getPropertyValue('--sp-zoom')).toBe('2');
    act(() => {
      collabStore.getState().setAnnotate({ active: true, ownerPeerId: OTHER_PEER });
    });
    expect(viewStore.getState().zoom[tileId]).toBeUndefined(); // 1
    expect(tile.style.getPropertyValue('--sp-zoom')).toBe('');
    const surface = tile.querySelector('.ae-annotate__surface') as HTMLElement;
    // the tile (`useTouchZoom`) listens natively: nothing of the surface reaches it
    const seen: string[] = [];
    for (const name of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) tile.addEventListener(name, () => seen.push(name));
    // a stroke: it reaches the overlay (frames go out) and the picture does not pan
    fireEvent.pointerDown(surface, { clientX: 400, clientY: 300, pointerId: 7, pointerType: 'mouse', button: 0 });
    fireEvent.pointerMove(surface, { clientX: 300, clientY: 250, pointerId: 7, pointerType: 'mouse' });
    fireEvent.pointerUp(surface, { clientX: 300, clientY: 250, pointerId: 7, pointerType: 'mouse' });
    expect(r.frames('annotate.stroke').length).toBeGreaterThan(0);
    expect(tile.style.getPropertyValue('--sp-pan-x')).toBe('');
    expect(tile.dataset['zoomed']).toBe('false');
    // ctrl+wheel on the surface: the page does not zoom (default prevented) and the tile does not either
    const wheel = new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true });
    Object.defineProperty(wheel, 'ctrlKey', { value: true }); // happy-dom drops ctrlKey from the init
    act(() => {
      surface.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(seen).toEqual([]);
    expect(viewStore.getState().zoom[tileId]).toBeUndefined();
    // the menu (or a pinch on the bars) raising the zoom while the mode is on is undone at once
    act(() => {
      viewStore.getState().setZoom(tileId, 3);
    });
    expect(viewStore.getState().zoom[tileId]).toBeUndefined();
    // the mode ends: the tile is free to zoom again
    act(() => {
      collabStore.getState().setAnnotate({ active: false, ownerPeerId: null });
      viewStore.getState().setZoom(tileId, 2);
    });
    expect(viewStore.getState().zoom[tileId]).toBe(2);
  });

  it('the element of the overlay is made once per tile: a render of the page that changes nothing of the tile does not commit it again', async () => {
    await mountRoom();
    act(() => {
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    const commits: string[] = [];
    tileProbe.onCommit = (id) => commits.push(id);
    act(() => {
      collabStore.getState().setEditor({ open: true }); // the page renders again (the dock slot changes), the screen tile has no reason to
    });
    expect(document.querySelector('.ae-room__editor')).not.toBeNull();
    expect(commits.filter((id) => id.endsWith(':screen'))).toEqual([]);
  });

  it('an overlay that is mounted while the engine is not there follows its arrival, with nothing else rendering it', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) }),
    );
    await mountRoom();
    const real = getAnnotations();
    act(() => {
      setAnnotations(null); // the inert engine while the page stays mounted
      peersStore.getState().setPeerStream(OTHER_PEER, 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus(OTHER_PEER, { screen: true });
    });
    const tile = screenTile() as HTMLElement;
    const video = tile.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { value: 1600, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 900, configurable: true });
    act(() => {
      video.dispatchEvent(new Event('loadedmetadata'));
      collabStore.getState().setAnnotate({ active: true, ownerPeerId: OTHER_PEER });
    });
    const surface = (): HTMLElement | null => tile.querySelector<HTMLElement>('.ae-annotate__surface');
    expect(surface()?.getAttribute('data-pointer-ready')).toBe('false'); // the inert engine lets nobody draw
    act(() => {
      setAnnotations(real);
    });
    expect(surface()?.getAttribute('data-pointer-ready')).toBe('true'); // the engine of the visit, as soon as it is there
  });

  it('the overlay talks to the engine of the visit, and the engine is gone with the room: no listener left on the bus', async () => {
    const r = await mountRoom();
    const api = getAnnotations();
    expect(api.canDraw(OTHER_PEER)).toBe(false); // the real engine answers (the inert default has no screen either), and nothing is shared yet
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(getAnnotations()).not.toBe(api); // back to the inert one
  });
});

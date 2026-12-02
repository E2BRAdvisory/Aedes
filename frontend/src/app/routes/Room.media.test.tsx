// P5-T19: snapshot, full screen, Document PiP (with its compact room view) and the wake lock mounted in the room page over the real runtime.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { fakeMediaTools, installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../features';
import { bootRig, ROOM, settle } from '../roomTesting';
import { clavisService, createDocumentPip, installRoomRuntime, setMediaTools, uninstallRoomRuntime, type MediaTools } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let stubs: { restore: () => void };

async function mountRoom(): Promise<void> {
  const r = bootRig();
  await r.runtime.dispose();
  installRoomRuntime(r.env);
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
}

const header = (): HTMLElement => screen.getByRole('banner', { name: 'Room header' });
const user = () => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });

/** A real `DocumentPip` over a fake window, so the page really opens, portals into and closes a second document. */
function realPip() {
  const pipDoc = document.implementation.createHTMLDocument('pip');
  const handlers = new Set<() => void>();
  const pipWin = {
    document: pipDoc,
    close: vi.fn(),
    addEventListener: (_t: string, h: () => void) => handlers.add(h),
    removeEventListener: (_t: string, h: () => void) => handlers.delete(h),
  };
  const win = { document, location: window.location, documentPictureInPicture: { requestWindow: () => Promise.resolve(pipWin) } } as unknown as Window;
  const pip = createDocumentPip({ win, embedded: () => false });
  const tools: MediaTools = fakeMediaTools({ documentPip: pip });
  setMediaTools(tools);
  return { pip, pipWin, pipDoc, handlers, tools };
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  buttonFlagsStore.setState({ status: 'ready', flags: NO_BUTTON_FLAGS });
});
afterEach(async () => {
  cleanup();
  stubs.restore();
  await uninstallRoomRuntime();
  setMediaTools(null);
  clavisService.reset({ forget: true });
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: media actions', () => {
  it('the Limen header carries the room snapshot, full screen and the floating window; each one works', async () => {
    const tools = fakeMediaTools();
    setMediaTools(tools);
    await mountRoom();
    const bar = within(header());
    await user().click(bar.getByRole('button', { name: 'Save room snapshot' }));
    await vi.waitFor(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
      expect(tools.snapshot.download).toHaveBeenCalledTimes(1);
    });
    await user().click(bar.getByRole('button', { name: 'Enter full screen' }));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
    expect(tools.fullscreen.toggle).toHaveBeenCalledWith(document.documentElement);
    expect(bar.getByRole('button', { name: 'Open floating window' })).toBeTruthy();
  });

  it('the Document PiP button is absent when the page is embedded, and the other two stay', async () => {
    setMediaTools(fakeMediaTools({ isEmbedded: () => true }));
    await mountRoom();
    const bar = within(header());
    expect(bar.queryByRole('button', { name: 'Open floating window' })).toBeNull();
    expect(bar.getByRole('button', { name: 'Save room snapshot' })).toBeTruthy();
  });

  it('the button flags of the operator remove each action', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ local: { snapshot: false }, main: { fullscreen: false, pip: false } }) });
    setMediaTools(fakeMediaTools());
    await mountRoom();
    const bar = within(header());
    expect(bar.queryByRole('button', { name: 'Save room snapshot' })).toBeNull();
    expect(bar.queryByRole('button', { name: 'Enter full screen' })).toBeNull();
    expect(bar.queryByRole('button', { name: 'Open floating window' })).toBeNull();
  });

  it('the floating window shows the compact room view of the participants, and leaving the room closes it', async () => {
    const { pip, pipDoc, pipWin, handlers } = realPip();
    await mountRoom();
    await user().click(within(header()).getByRole('button', { name: 'Open floating window' }));
    await vi.waitFor(() => {
      expect(pip.isOpen()).toBe(true);
    });
    const view = pipDoc.querySelector('[aria-label="Floating room view"]');
    expect(view).not.toBeNull();
    // the other participant and the own tile, as in the grid, and nothing that plays sound
    expect(view?.querySelectorAll('[data-sp-tile]').length).toBe(2);
    expect(pipDoc.querySelector('audio')).toBeNull();
    // the room page unmounts (exit, back navigation): the window goes and no listener stays on it
    cleanup();
    expect(pip.isOpen()).toBe(false);
    expect(pipWin.close).toHaveBeenCalled();
    expect(handlers.size).toBe(0);
  });

  describe('on a narrow screen (header of 640 px or less)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });
    const narrowScreen = (): void => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 640px)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
    };

    it('the room snapshot and the floating window leave the Limen for the More menu, and work from there', async () => {
      narrowScreen();
      const { pipDoc, pip, tools } = realPip();
      await mountRoom();
      const bar = within(header());
      expect(bar.queryByRole('button', { name: 'Save room snapshot' })).toBeNull();
      expect(bar.queryByRole('button', { name: 'Open floating window' })).toBeNull();
      expect(bar.queryByRole('button', { name: 'Enter full screen' })).toBeNull();
      await user().click(screen.getByRole('button', { name: 'More' }));
      await user().click(screen.getByRole('menuitem', { name: 'Save room snapshot' }));
      await vi.waitFor(() => {
        // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
        expect(tools.snapshot.download).toHaveBeenCalledTimes(1);
      });
      await user().click(screen.getByRole('button', { name: 'More' }));
      await user().click(screen.getByRole('menuitem', { name: 'Open floating window' }));
      await vi.waitFor(() => {
        expect(pip.isOpen()).toBe(true);
      });
      expect(pipDoc.querySelector('[aria-label="Floating room view"]')).not.toBeNull(); // the portal does not depend on the button
      await user().click(screen.getByRole('button', { name: 'More' }));
      await user().click(screen.getByRole('menuitem', { name: 'Close floating window' }));
      expect(pip.isOpen()).toBe(false);
    });

    it('the button flags still remove the More menu rows', async () => {
      narrowScreen();
      buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ local: { snapshot: false }, main: { pip: false } }) });
      setMediaTools(fakeMediaTools());
      await mountRoom();
      await user().click(screen.getByRole('button', { name: 'More' }));
      expect(screen.queryByRole('menuitem', { name: 'Save room snapshot' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Open floating window' })).toBeNull();
    });

    it('embedded: no floating window row either', async () => {
      narrowScreen();
      setMediaTools(fakeMediaTools({ isEmbedded: () => true }));
      await mountRoom();
      await user().click(screen.getByRole('button', { name: 'More' }));
      expect(screen.getByRole('menuitem', { name: 'Save room snapshot' })).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: 'Open floating window' })).toBeNull();
    });
  });

  it('the More menu offers "Keep screen on" and drives the wake lock; the page releases it on unmount', async () => {
    const tools = fakeMediaTools();
    setMediaTools(tools);
    await mountRoom();
    await user().click(screen.getByRole('button', { name: 'More' }));
    await user().click(screen.getByRole('menuitemcheckbox', { name: 'Keep screen on' }));
    expect(tools.wakeLock.setManual).toHaveBeenCalledWith(true);
    cleanup();
    expect(tools.wakeLock.setManual).toHaveBeenLastCalledWith(false);
    expect(tools.wakeLock.setAuto).toHaveBeenLastCalledWith(false);
  });

  it('without the API the More menu has no wake lock row', async () => {
    const base = fakeMediaTools();
    setMediaTools({ ...base, wakeLock: { ...base.wakeLock, isSupported: () => false } });
    await mountRoom();
    await user().click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Keep screen on' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Keep screen on' })).toBeNull();
  });
});

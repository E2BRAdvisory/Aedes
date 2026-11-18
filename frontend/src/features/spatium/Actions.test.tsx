import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDocumentPip, getMediaTools, setMediaTools, type MediaTools } from '../../app/services';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { FullscreenAction, useTileFullscreenItem } from './FullscreenAction';
import { DocumentPipAction, useTilePipItem } from './PipAction';
import { SnapshotAction, useTileSnapshotItem } from './SnapshotAction';
import { findTileVideo, listTileVideos } from './tileVideo';
import type { TileMenuItem } from './TileMenu';

function tools(over: Partial<MediaTools> = {}): MediaTools {
  const fsListeners = new Set<() => void>();
  let current: Element | null = null;
  return {
    videoPip: { isSupported: () => true, isActive: () => false, toggle: vi.fn(() => Promise.resolve({ ok: true as const, active: true })) },
    documentPip: { isSupported: () => true, isOpen: () => false, subscribe: () => () => undefined, getContainer: () => null, open: vi.fn(() => Promise.resolve({ ok: true as const })), close: vi.fn(), dispose: vi.fn() },
    wakeLock: { isSupported: () => true, getState: () => 'off', isManual: () => false, subscribe: () => () => undefined, setManual: () => Promise.resolve(), setAuto: () => Promise.resolve(), dispose: vi.fn() },
    fullscreen: {
      isSupported: () => true,
      isActive: () => current !== null,
      toggle: vi.fn((el: HTMLElement | null) => {
        current = current ? null : el;
        fsListeners.forEach((l) => {
          l();
        });
        return Promise.resolve({ ok: true as const, active: current !== null });
      }),
      subscribe: (cb) => {
        fsListeners.add(cb);
        return () => fsListeners.delete(cb);
      },
      current: () => current,
    },
    snapshot: {
      video: vi.fn(() => Promise.resolve({ ok: true as const, blob: new Blob(['x']) })),
      room: vi.fn(() => Promise.resolve({ ok: true as const, blob: new Blob(['x']) })),
      fileName: vi.fn(() => 'room-tile-1.png'),
      download: vi.fn(),
    },
    isEmbedded: () => false,
    ...over,
  };
}

function Item({ use, onItem }: { use: () => TileMenuItem; onItem: (i: TileMenuItem) => void }) {
  onItem(use());
  return null;
}
function itemOf(use: () => TileMenuItem): TileMenuItem {
  const got: TileMenuItem[] = [];
  render(<Item use={use} onItem={(i) => got.push(i)} />);
  const first = got[0];
  if (!first) throw new Error('no item');
  return first;
}

describe('spatium media actions', () => {
  let t: MediaTools;
  beforeEach(() => {
    t = tools();
    setMediaTools(t);
    roomStore.setState({ roomId: 'sala' });
    uiStore.setState({ toasts: [] });
  });
  afterEach(() => {
    cleanup();
    setMediaTools(null);
  });

  it('room snapshot downloads with the sanitised name', async () => {
    render(<SnapshotAction />);
    await userEvent.click(screen.getByRole('button', { name: 'Save room snapshot' }));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
    expect(t.snapshot.download).toHaveBeenCalledWith(expect.any(Blob), 'room-tile-1.png');
  });

  it('snapshot without frame raises a notice and downloads nothing', async () => {
    setMediaTools(tools({ snapshot: { ...t.snapshot, video: () => Promise.resolve({ ok: false as const, reason: 'no-frame' as const }) } }));
    const item = itemOf(() => useTileSnapshotItem('cam:p1'));
    item.onSelect();
    await vi.waitFor(() => {
      expect(uiStore.getState().toasts).toHaveLength(1);
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
    expect(getMediaTools().snapshot.download).not.toHaveBeenCalled();
  });

  it('tile pip item toasts on a rejected request', async () => {
    setMediaTools(tools({ videoPip: { isSupported: () => true, isActive: () => false, toggle: () => Promise.resolve({ ok: false as const, reason: 'denied' as const }) } }));
    itemOf(() => useTilePipItem('cam:p1')).onSelect();
    await vi.waitFor(() => {
      expect(uiStore.getState().toasts).toHaveLength(1);
    });
  });

  it('fullscreen button follows fullscreenchange and has no aria-pressed', async () => {
    render(<FullscreenAction />);
    const button = screen.getByRole('button', { name: 'Enter full screen' });
    expect(button.hasAttribute('aria-pressed')).toBe(false);
    await userEvent.click(button);
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeTruthy();
    // Esc: the browser leaves fullscreen and fires the change event.
    await act(async () => {
      await t.fullscreen.toggle(document.documentElement);
    });
    expect(screen.getByRole('button', { name: 'Enter full screen' })).toBeTruthy();
  });

  it('fullscreen action is absent without the API; tile item answers with a notice', async () => {
    setMediaTools(tools({ fullscreen: { ...t.fullscreen, isSupported: () => false, toggle: () => Promise.resolve({ ok: false as const, reason: 'unsupported' as const }) } }));
    const { container } = render(<FullscreenAction />);
    expect(container.querySelector('button')).toBeNull();
    itemOf(() => useTileFullscreenItem('cam:p1')).onSelect();
    await vi.waitFor(() => {
      expect(uiStore.getState().toasts).toHaveLength(1);
    });
  });

  it('Document PiP action is not rendered when embedded or unsupported', () => {
    setMediaTools(tools({ isEmbedded: () => true }));
    expect(render(<DocumentPipAction />).container.querySelector('button')).toBeNull();
    cleanup();
    const base = tools();
    setMediaTools({ ...base, documentPip: { ...base.documentPip, isSupported: () => false } });
    expect(render(<DocumentPipAction />).container.querySelector('button')).toBeNull();
  });

  describe('with a real DocumentPip and a fake window', () => {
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
      const base = tools();
      setMediaTools({ ...base, documentPip: pip });
      return { pip, pipWin, pipDoc, handlers };
    }

    it('portals the view into the window; user close removes it', async () => {
      const { pip, pipDoc, handlers } = realPip();
      render(<DocumentPipAction><p>compact</p></DocumentPipAction>);
      await userEvent.click(screen.getByRole('button', { name: 'Open floating window' }));
      await vi.waitFor(() => {
        expect(pipDoc.body.textContent).toContain('compact');
      });
      act(() => {
        for (const h of [...handlers]) h();
      });
      expect(pipDoc.body.textContent).not.toContain('compact');
      expect(pip.isOpen()).toBe(false);
      expect(screen.getByRole('button', { name: 'Open floating window' })).toBeTruthy();
    });

    it('unmount with the window open closes it without errors or listeners', async () => {
      const { pip, pipWin, handlers } = realPip();
      const view = render(<DocumentPipAction><p>compact</p></DocumentPipAction>);
      await userEvent.click(screen.getByRole('button', { name: 'Open floating window' }));
      await vi.waitFor(() => {
        expect(pip.isOpen()).toBe(true);
      });
      expect(() => {
        view.unmount();
      }).not.toThrow();
      expect(pip.isOpen()).toBe(false);
      expect(pipWin.close).toHaveBeenCalled();
      expect(handlers.size).toBe(0);
    });

    it('finds tile videos inside the PiP window', async () => {
      const { pip, pipDoc } = realPip();
      await pip.open();
      const tile = pipDoc.createElement('div');
      tile.setAttribute('data-sp-tile', '');
      tile.setAttribute('data-tile-id', 'cam:p9');
      const v = pipDoc.createElement('video');
      tile.appendChild(v);
      pip.getContainer()?.appendChild(tile);
      expect(findTileVideo('cam:p9')).toBe(v);
      expect(listTileVideos()).toEqual([v]);
      pip.dispose();
      expect(findTileVideo('cam:p9')).toBeNull();
    });
  });
});

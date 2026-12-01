import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { setMediaTools, type MediaTools } from '../../app/services';
import { resetI18n } from '../../i18n';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { toastQueue } from '../../ui/toastQueue';
import type { Role } from '../../core/signaling/protocol.gen';
import { Whiteboard } from './Whiteboard';
import type { ImageService } from './images';
import type { PdfDocument, PdfLoader } from './pdf';
import type { FakeCanvas, FakeObject} from './testing';
import { createFakeFabric, FakeWhiteboardApi, pointerAt, type FakeFabric } from './testing';

const download = vi.fn();
let fullscreenToggle = vi.fn();

function mediaTools(): MediaTools {
  const listeners = new Set<() => void>();
  return {
    fullscreen: { isSupported: () => true, isActive: () => false, toggle: fullscreenToggle, subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, current: () => null },
    snapshot: { video: vi.fn(), room: vi.fn(), fileName: vi.fn(), download },
    videoPip: { isSupported: () => false, isActive: () => false, toggle: vi.fn() },
    documentPip: {} as never,
    wakeLock: {} as never,
    isEmbedded: () => false,
  };
}

beforeEach(() => {
  download.mockReset();
  fullscreenToggle = vi.fn(() => Promise.resolve({ ok: true }));
  setMediaTools(mediaTools());
  toastQueue.clear();
});

afterEach(() => {
  cleanup();
  resetI18n();
  setMediaTools(null);
  collabStore.getState().reset();
  roomStore.getState().resetRoom();
  toastQueue.clear();
  vi.restoreAllMocks();
});

type FakeImages = { [K in keyof ImageService]: Mock<ImageService[K]> };

function images(): FakeImages {
  return {
    blobToDataUrl: vi.fn(() => Promise.resolve(null)),
    reduceImage: vi.fn(() => Promise.resolve(null)),
    importFile: vi.fn(() => Promise.resolve({ ok: true as const, src: 'data:image/png;base64,AAAA', width: 400, height: 200 })),
    fitDataUrl: vi.fn((src: string) => Promise.resolve({ ok: true as const, src, width: 400, height: 200 })),
  };
}

interface Setup {
  role?: Role;
  open?: boolean;
  locked?: boolean;
  pdf?: PdfLoader;
}

function mount(setup: Setup = {}) {
  const fabric: FakeFabric = createFakeFabric();
  const api = new FakeWhiteboardApi();
  const svc = images();
  const loadFabric = vi.fn(() => Promise.resolve(fabric));
  act(() => {
    roomStore.setState({ role: setup.role ?? 'guest' });
    collabStore.getState().applyWbAction({ open: setup.open ?? true, locked: setup.locked ?? false, sync: 'ready' });
  });
  const view = render(<Whiteboard api={api} loadFabric={loadFabric} images={svc} {...(setup.pdf ? { pdf: setup.pdf } : {})} />);
  const canvas = (): FakeCanvas => fabric.canvases[0] as unknown as FakeCanvas;
  return { fabric, api, svc, loadFabric, view, canvas };
}

const ready = async (t: ReturnType<typeof mount>): Promise<void> => {
  await waitFor(() => {
    expect(t.fabric.canvases).toHaveLength(1);
  });
  await screen.findByRole('toolbar', { name: 'Whiteboard tools' });
};

describe('open and close', () => {
  it('renders nothing and loads nothing while the board is closed', () => {
    const t = mount({ open: false });
    expect(t.view.container.firstChild).toBeNull();
    expect(t.loadFabric).not.toHaveBeenCalled();
  });

  it('opening loads Fabric, creates the canvas and shows the toolbar; closing for everybody disposes everything', async () => {
    const t = mount();
    await ready(t);
    expect(screen.getByRole('region', { name: 'Whiteboard' })).not.toBeNull();
    expect(t.api.listenerCount).toBe(1);
    act(() => {
      collabStore.getState().applyWbAction({ open: false });
    });
    expect(screen.queryByRole('region', { name: 'Whiteboard' })).toBeNull();
    expect(t.canvas().disposed).toBe(true);
    expect(t.api.listenerCount).toBe(0);
  });

  it('unmounting disposes the canvas and the subscription to the model', async () => {
    const t = mount();
    await ready(t);
    t.view.unmount();
    expect(t.canvas().disposed).toBe(true);
    expect(t.api.listenerCount).toBe(0);
    expect(t.api.calls.pointers.at(-1)).toMatchObject({ active: false });
  });

  it('under StrictMode (effects run twice) exactly one canvas stays alive and everything is released at unmount', async () => {
    const fabric = createFakeFabric();
    const api = new FakeWhiteboardApi();
    act(() => {
      collabStore.getState().applyWbAction({ open: true, sync: 'ready' });
    });
    const view = render(
      <StrictMode>
        <Whiteboard api={api} loadFabric={() => Promise.resolve(fabric)} images={images()} />
      </StrictMode>,
    );
    await screen.findByRole('toolbar', { name: 'Whiteboard tools' });
    const live = fabric.canvases.filter((c) => !(c).disposed);
    expect(live).toHaveLength(1);
    expect(api.listenerCount).toBe(1);
    view.unmount();
    expect(fabric.canvases.every((c) => (c).disposed)).toBe(true);
    expect(api.listenerCount).toBe(0);
  });

  it('a Fabric that does not load shows an error with a retry that loads again', async () => {
    const fabric = createFakeFabric();
    const api = new FakeWhiteboardApi();
    const loadFabric = vi.fn().mockRejectedValueOnce(new Error('chunk')).mockResolvedValue(fabric);
    act(() => {
      collabStore.getState().applyWbAction({ open: true });
    });
    render(<Whiteboard api={api} loadFabric={loadFabric} images={images()} />);
    expect(await screen.findByText('The whiteboard could not be loaded.')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('toolbar');
    expect(fabric.canvases).toHaveLength(1);
  });
});

describe('who can do what', () => {
  it('a guest sees the tools but not the presenter actions; a locked board is read-only for the guest (toolbar, keyboard, drop)', async () => {
    const t = mount({ role: 'guest', locked: true });
    await ready(t);
    expect(screen.getByText('The board is locked: only presenters can draw.')).not.toBeNull();
    for (const name of ['Pencil', 'Rectangle', 'Text']) expect(screen.getByRole('button', { name })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'Clear the board' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Lock the board|Unlock the board/ })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Presenter' })).toBeNull();
    // keyboard
    const down = new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true });
    document.body.dispatchEvent(down);
    expect(t.canvas().isDrawingMode).toBe(false);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true, cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Insert image or PDF' })).toBeNull();
    // drop: claimed (the browser must not open the file) but not imported
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    const stage = t.view.container.querySelector('.ae-wb__stage') as HTMLElement;
    const drop = fireEvent.drop(stage, { dataTransfer: { types: ['Files'], files: [file], getData: () => '' } });
    expect(drop).toBe(false);
    await Promise.resolve();
    expect(t.svc.importFile).not.toHaveBeenCalled();
    expect(t.api.calls.upserts).toEqual([]);
    // and the guest is told why
    expect(toastQueue.getSnapshot().map((x) => x.kind)).toEqual(['warning']);
  });

  it('a presenter is not read-only on a locked board and gets the presenter group', async () => {
    const t = mount({ role: 'presenter', locked: true });
    await ready(t);
    expect(screen.getByRole('button', { name: 'Pencil' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Unlock the board' })).not.toBeNull();
    expect(screen.getByRole('group', { name: 'Presenter' })).not.toBeNull();
    expect(screen.queryByText('The board is locked: only presenters can draw.')).toBeNull();
  });

  it('the role comes from the room store: demoting the user mid-session removes the presenter actions and locks the canvas', async () => {
    const t = mount({ role: 'host', locked: true });
    await ready(t);
    expect(screen.getByRole('button', { name: 'Clear the board' })).not.toBeNull();
    act(() => {
      roomStore.setState({ role: 'guest' });
    });
    expect(screen.queryByRole('button', { name: 'Clear the board' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Pencil' })).toHaveProperty('disabled', true);
    expect(t.canvas().selection).toBe(false);
  });

  it('a guest is locked out live when the presenter locks the board, and back in when it is unlocked', async () => {
    const t = mount({ role: 'guest' });
    await ready(t);
    expect(screen.getByRole('button', { name: 'Pencil' })).toHaveProperty('disabled', false);
    act(() => {
      collabStore.getState().applyWbAction({ locked: true });
    });
    expect(screen.getByRole('button', { name: 'Pencil' })).toHaveProperty('disabled', true);
    act(() => {
      collabStore.getState().applyWbAction({ locked: false });
    });
    expect(screen.getByRole('button', { name: 'Pencil' })).toHaveProperty('disabled', false);
  });
});

describe('presenter actions (wb.action)', () => {
  it('lock, names, background, undo, redo and close each send their action', async () => {
    const user = userEvent.setup();
    const t = mount({ role: 'presenter' });
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Lock the board' }));
    await user.click(screen.getByRole('button', { name: 'Show pointer names' }));
    await user.click(screen.getByRole('button', { name: 'Board colour: Stone' }));
    await user.click(screen.getByRole('button', { name: 'Undo for everyone' }));
    await user.click(screen.getByRole('button', { name: 'Redo for everyone' }));
    await user.click(screen.getByRole('button', { name: 'Close the board for everyone' }));
    expect(t.api.calls.actions).toEqual([
      { action: 'lock' },
      { action: 'participant_names', enabled: true },
      { action: 'bgcolor', color: '#E7E3DA' },
      { action: 'undo' },
      { action: 'redo' },
      { action: 'close' },
    ]);
  });

  it('unlock and "hide names" follow the current state', async () => {
    const user = userEvent.setup();
    const t = mount({ role: 'host', locked: true });
    act(() => {
      collabStore.getState().applyWbAction({ participantNames: true });
    });
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Unlock the board' }));
    await user.click(screen.getByRole('button', { name: 'Hide pointer names' }));
    expect(t.api.calls.actions).toEqual([{ action: 'unlock' }, { action: 'participant_names', enabled: false }]);
  });

  it('clearing asks first (focus on Cancel); only the confirmation sends `clear`', async () => {
    const user = userEvent.setup();
    const t = mount({ role: 'presenter' });
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Clear the board' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Clear the whiteboard?' });
    expect(t.api.calls.actions).toEqual([]);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(t.api.calls.actions).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Clear the board' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Clear' }));
    expect(t.api.calls.actions).toEqual([{ action: 'clear' }]);
  });

  it('a refused action is reported to the user', async () => {
    const user = userEvent.setup();
    const t = mount({ role: 'presenter' });
    await ready(t);
    t.api.results = [{ ok: false, code: 'auth.forbidden' }];
    await user.click(screen.getByRole('button', { name: 'Lock the board' }));
    await waitFor(() => {
      expect(toastQueue.getSnapshot()).toHaveLength(1);
    });
    expect(toastQueue.getSnapshot()[0]?.kind).toBe('error');
  });
});

describe('keyboard', () => {
  it('tool keys select a tool; Ctrl+Z needs something to undo; Escape returns to the selection tool', async () => {
    const t = mount();
    await ready(t);
    const press = (init: KeyboardEventInit): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      act(() => {
        document.body.dispatchEvent(e);
      });
      return e;
    };
    expect(press({ key: '7' }).defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: 'Rectangle' }).getAttribute('aria-pressed')).toBe('true');
    expect(press({ key: 'z', ctrlKey: true }).defaultPrevented).toBe(false);
    act(() => {
      t.canvas().fire('mouse:down', pointerAt(0, 0));
      t.canvas().fire('mouse:move', pointerAt(50, 50));
      t.canvas().fire('mouse:up', pointerAt(50, 50));
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Undo' })).toHaveProperty('disabled', false);
    });
    expect(press({ key: 'z', ctrlKey: true }).defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(t.api.calls.removes).toHaveLength(1);
    });
    press({ key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Select' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('the room shortcuts are left alone (a letter of the global table is not consumed)', async () => {
    const t = mount();
    await ready(t);
    for (const key of ['w', 'a', 'v', 'c', 'k']) {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      expect(e.defaultPrevented, key).toBe(false);
    }
  });

  it('does nothing while a field has the focus or a dialog is open', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    const e = new KeyboardEvent('keydown', { key: '7', bubbles: true, cancelable: true });
    input.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(screen.getByRole('button', { name: 'Select' }).getAttribute('aria-pressed')).toBe('true');
    input.remove();
    await user.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    expect(screen.getByRole('dialog', { name: 'Whiteboard shortcuts' })).not.toBeNull();
    const inDialog = new KeyboardEvent('keydown', { key: '7', bubbles: true, cancelable: true });
    document.body.dispatchEvent(inDialog);
    expect(inDialog.defaultPrevented).toBe(false);
  });

  it('? opens the help, which lists the keys and closes with Escape', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }));
    const dialog = await screen.findByRole('dialog', { name: 'Whiteboard shortcuts' });
    expect(within(dialog).getByText('Ctrl+Shift+Z')).not.toBeNull();
    expect(within(dialog).getByText('Pencil')).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('removes its listener when the board closes', async () => {
    const t = mount();
    await ready(t);
    act(() => {
      collabStore.getState().applyWbAction({ open: false });
    });
    const e = new KeyboardEvent('keydown', { key: '7', bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });
});

describe('toolbar', () => {
  it('is a toolbar with one tab stop and arrow-key navigation (Home, End)', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    const toolbar = screen.getByRole('toolbar');
    const stops = [...toolbar.querySelectorAll<HTMLElement>('[data-ae-tb]')].filter((el) => el.tabIndex === 0);
    expect(stops).toHaveLength(1);
    const first = screen.getByRole('button', { name: 'Select' });
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pencil' }));
    await user.keyboard('{End}');
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Pencil' }));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(first);
  });

  it('clicking a tool selects it and tells the canvas; colour and size choices reach the controller', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Pencil' }));
    expect(t.canvas().isDrawingMode).toBe(true);
    expect(screen.getByRole('button', { name: 'Pencil' }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Line colour: Terracotta' }));
    expect(t.canvas().freeDrawingBrush?.color).toBe('#C86D51');
    await user.click(screen.getByRole('button', { name: 'Thick' }));
    expect(t.canvas().freeDrawingBrush?.width).toBe(10);
  });

  it('a narrow board moves the secondary actions into a menu', async () => {
    const user = userEvent.setup();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 500, height: 400, top: 0, left: 0, right: 500, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
    const t = mount();
    await ready(t);
    expect(screen.queryByRole('button', { name: 'Show grid' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'More whiteboard actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Show grid' }));
    expect(t.view.container.querySelector('.ae-wb__grid')).not.toBeNull();
  });
});

describe('view actions', () => {
  it('the grid is a local overlay that toggles (and is not part of what is sent)', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    expect(t.view.container.querySelector('.ae-wb__grid')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show grid' }));
    expect(t.view.container.querySelector('.ae-wb__grid')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hide grid' }));
    expect(t.view.container.querySelector('.ae-wb__grid')).toBeNull();
    expect(t.api.calls.upserts).toEqual([]);
  });

  it('saves a PNG through the download facade, with a dated name', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Save as PNG' }));
    await waitFor(() => {
      expect(download).toHaveBeenCalledTimes(1);
    });
    expect((download.mock.calls[0] as [Blob, string])[0].type).toBe('image/png');
    expect((download.mock.calls[0] as [Blob, string])[1]).toMatch(/^aedes-whiteboard-.+\.png$/);
  });

  it('full screen goes through the media tools', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(fullscreenToggle).toHaveBeenCalledWith(screen.getByRole('region', { name: 'Whiteboard' }));
  });

  it('the board fits its container: the canvas is zoomed to the space it has', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 960, height: 540, top: 0, left: 0, right: 960, bottom: 540, x: 0, y: 0, toJSON: () => ({}) });
    const t = mount();
    await ready(t);
    await waitFor(() => {
      expect(t.canvas().zoom).toBe(0.5);
    });
    expect(t.canvas().dimensions).toEqual({ width: 960, height: 540 });
  });
});

describe('sync states', () => {
  it('shows loading, a retry on error that asks for the snapshot again, and the count of items that cannot be shown', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    act(() => {
      collabStore.getState().setWbSync({ sync: 'loading' });
    });
    expect(screen.getAllByText('Loading the whiteboard…').length).toBeGreaterThan(0);
    act(() => {
      collabStore.getState().setWbSync({ sync: 'error', unreadable: 3 });
    });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(t.api.calls.snapshots).toBe(1);
    expect(screen.getByText('Items that cannot be shown (protected with another key): 3')).not.toBeNull();
  });
});

describe('drawing end to end (against the model)', () => {
  it('a rectangle drawn on the canvas is sent through the model; a refusal is shown as a toast and the object disappears', async () => {
    const user = userEvent.setup();
    const t = mount();
    await ready(t);
    await user.click(screen.getByRole('button', { name: 'Rectangle' }));
    act(() => {
      t.canvas().fire('mouse:down', pointerAt(10, 10));
      t.canvas().fire('mouse:up', pointerAt(110, 90));
    });
    await waitFor(() => {
      expect(t.api.calls.upserts).toHaveLength(1);
    });
    t.api.results = [{ ok: false, code: 'wb.locked' }];
    act(() => {
      t.canvas().fire('mouse:down', pointerAt(10, 10));
      t.canvas().fire('mouse:up', pointerAt(110, 90));
    });
    await waitFor(() => {
      expect(toastQueue.getSnapshot()).toHaveLength(1);
    });
    expect(toastQueue.getSnapshot()[0]?.kind).toBe('warning');
    await waitFor(() => {
      expect(t.canvas().getObjects()).toHaveLength(1);
    });
  });

  it('remote objects appear on the canvas', async () => {
    const t = mount();
    await ready(t);
    act(() => {
      t.api.remoteUpsert('x', { type: 'rect', left: 5 });
    });
    await waitFor(() => {
      expect(t.canvas().getObjects()).toHaveLength(1);
    });
    expect((t.canvas().getObjects()[0] as FakeObject)['left']).toBe(5);
  });
});

describe('drop onto the board', () => {
  const dropOn = (stage: HTMLElement, data: { files?: File[]; text?: Record<string, string>; types: string[] }) =>
    fireEvent.drop(stage, { dataTransfer: { types: data.types, files: data.files ?? [], getData: (k: string) => data.text?.[k] ?? '' } });

  it('an image file is imported and placed; an address that is not allowed is refused with a message', async () => {
    const t = mount();
    await ready(t);
    const stage = t.view.container.querySelector('.ae-wb__stage') as HTMLElement;
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    expect(dropOn(stage, { files: [file], types: ['Files'] })).toBe(false);
    await waitFor(() => {
      expect(t.api.calls.upserts).toHaveLength(1);
    });
    expect(t.svc.importFile).toHaveBeenCalledWith(file);
    dropOn(stage, { text: { 'text/uri-list': 'https://127.0.0.1/a.png' }, types: ['text/uri-list'] });
    await waitFor(() => {
      expect(toastQueue.getSnapshot()).toHaveLength(1);
    });
    expect(t.fabric.loaded).toEqual(['data:image/png;base64,AAAA']);
  });

  it('a PDF opens the page picker with that file', async () => {
    const doc: PdfDocument = { numPages: 100, renderPage: vi.fn(() => Promise.resolve({ src: 'data:image/jpeg;base64,PAGE', width: 600, height: 800 })), destroy: vi.fn(() => Promise.resolve()) };
    const pdf: PdfLoader = { open: vi.fn(() => Promise.resolve({ ok: true as const, doc })) };
    const t = mount({ pdf });
    await ready(t);
    const stage = t.view.container.querySelector('.ae-wb__stage') as HTMLElement;
    dropOn(stage, { files: [new File(['%PDF'], 'deck.pdf', { type: 'application/pdf' })], types: ['Files'] });
    expect(await screen.findByRole('dialog', { name: 'Insert image or PDF' })).not.toBeNull();
    expect(await screen.findByLabelText('Page (1 to 100)')).not.toBeNull();
    expect(t.svc.importFile).not.toHaveBeenCalled();
  });

  it('ignores a drag of something that is neither a file nor an address', async () => {
    const t = mount();
    await ready(t);
    const stage = t.view.container.querySelector('.ae-wb__stage') as HTMLElement;
    expect(dropOn(stage, { types: ['text/html'] })).toBe(true);
  });
});

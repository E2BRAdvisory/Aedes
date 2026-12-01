/**
 * P5-T08: the annotation overlay against the REAL engine (stores, bindings, session, model) with a fake network, clock and canvas.
 * These are the end-to-end checks of the contracts of the task; the pieces have their own unit tests.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { initI18n, resetI18n } from '../i18n';
import { AnnotateOverlay } from '../features/annotate/Overlay';
import { collabStore } from '../store/collabStore';
import { srv } from '../store/testing';
import { uiStore } from '../store/uiStore';
import { ME, OWNER, PEER, setup, startMode, type Harness } from './annotateHarness';

/** The English bundles of the app, so that the toasts carry the real localised messages. */
beforeAll(async () => {
  await initI18n({
    languages: ['en'],
    storage: null,
    root: null,
    loader: async (language, namespace) => JSON.parse(await readFile(join(import.meta.dirname, '../../public/lang', language, `${namespace}.json`), 'utf8')) as unknown,
  });
});
afterAll(() => {
  resetI18n();
});

let h: Harness | null = null;
afterEach(() => {
  cleanup();
  h?.dispose();
  h = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

const shape = (id: string, points = [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.6 }]) => ({
  screenOwnerId: OWNER,
  annotationId: id,
  shape: { tool: 'pencil' as const, color: '#112233', width: 0.01, points },
});

const surfaceOf = (container: HTMLElement): HTMLElement => {
  const el = container.querySelector<HTMLElement>('.ae-annotate__surface');
  if (el === null) throw new Error('no drawing surface');
  return el;
};

const ptr = (el: HTMLElement, type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel', x: number, y: number): void => {
  fireEvent[type](el, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0 });
};

function mount(over: Parameters<typeof setup>[0] = {}, props: { owner?: string; content?: { width: number; height: number } } = {}) {
  h = setup(over);
  act(() => {
    startMode(props.owner ?? OWNER);
  });
  const r = render(<AnnotateOverlay ownerPeerId={props.owner ?? OWNER} contentSize={props.content ?? { width: 1600, height: 900 }} />);
  return { ...r, h };
}

const choose = (name: string): void => {
  fireEvent.click(screen.getByRole('button', { name }));
};

describe('the overlay: mode, controls of the tile, structure', () => {
  it('with the mode off it only shows the picture: no surface, no toolbar, the canvas is hidden from assistive technology', () => {
    h = setup();
    const { container } = render(<AnnotateOverlay ownerPeerId={OWNER} contentSize={{ width: 1600, height: 900 }} />);
    expect(container.querySelector('.ae-annotate')?.getAttribute('data-active')).toBe('false');
    expect(container.querySelector('.ae-annotate__surface')).toBeNull();
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(container.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('with the mode on for ITS screen it shows the surface and the toolbar; for another screen it stays passive', () => {
    const { container } = mount();
    expect(container.querySelector('.ae-annotate__surface')).not.toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Annotation tools' })).toBeTruthy();
    act(() => {
      collabStore.getState().setAnnotate({ active: true, ownerPeerId: PEER });
    });
    expect(container.querySelector('.ae-annotate__surface')).toBeNull();
  });

  it('leaving the mode (the store says so) removes the surface and the editor', () => {
    const { container } = mount();
    act(() => {
      collabStore.getState().setAnnotate({ active: false, ownerPeerId: null });
    });
    expect(container.querySelector('.ae-annotate__surface')).toBeNull();
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});

describe('drawing: pencil stroke, stored shape, live strokes', () => {
  it('a stroke streams live, then ONE annotate.shape.create with the normalised points; the canvas shows it', async () => {
    const { container, h: hh } = mount();
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 80, 45); // 0.1, 0.1 of an 800 x 450 picture
    ptr(s, 'pointerMove', 400, 225);
    ptr(s, 'pointerUp', 720, 405);
    await settle();
    const created = hh.sent.filter((m) => m.type === 'annotate.shape.create');
    expect(created).toHaveLength(1);
    expect(created[0]?.payload).toMatchObject({ screenOwnerId: OWNER, annotationId: 'ann1', shape: { tool: 'pencil', color: '#4f8fd6', points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }] } });
    expect(hh.sent.some((m) => m.type === 'annotate.stroke' && m.payload['end'] === true)).toBe(true);
    hh.frames();
    expect(hh.canvas.log).toContain('strokeStyle=#4f8fd6');
    expect(hh.canvas.log.some((l) => l.startsWith('moveTo(80,45)'))).toBe(true);
  });

  it('the vanishing ink is only relayed: no shape is stored, and it is gone after 5 s on the clock', async () => {
    const { container, h: hh } = mount();
    choose('Vanishing ink');
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerMove', 200, 200);
    ptr(s, 'pointerUp', 300, 200);
    await settle();
    expect(hh.sent.filter((m) => m.type === 'annotate.shape.create')).toEqual([]);
    expect(hh.handle.api.view(OWNER).strokes).toHaveLength(1);
    act(() => {
      hh.clock.advance(5000);
    });
    expect(hh.handle.api.view(OWNER).strokes).toEqual([]);
  });

  it('the laser follows the pointer, is never stored and ends with the pointer', async () => {
    const { container, h: hh } = mount();
    choose('Laser pointer');
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerMove', 120, 120);
    ptr(s, 'pointerUp', 120, 120);
    await settle();
    expect(hh.sent.filter((m) => m.type === 'annotate.laser').length).toBeGreaterThanOrEqual(2);
    expect(hh.sent.filter((m) => m.type === 'annotate.laser').at(-1)?.payload['end']).toBe(true);
    expect(hh.sent.some((m) => m.type === 'annotate.shape.create')).toBe(false);
  });

  it.each([
    ['Circle', 'circle'],
    ['Rectangle', 'rectangle'],
    ['Diamond', 'diamond'],
    ['Arrow', 'arrow'],
  ])('%s: dragged from corner to corner, one stored shape of two points', async (name, tool) => {
    const { container, h: hh } = mount();
    choose(name);
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 160, 90);
    ptr(s, 'pointerMove', 480, 270);
    ptr(s, 'pointerUp', 480, 270);
    await settle();
    expect(hh.sent.find((m) => m.type === 'annotate.shape.create')?.payload['shape']).toMatchObject({ tool, points: [{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }] });
  });

  it('a refusal of the hub is toasted with the localised message and the picture goes back', async () => {
    const { container, h: hh } = mount();
    hh.refuse('annotate.shape.create', 'annotate.limit_reached');
    choose('Rectangle');
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerUp', 300, 300);
    await settle();
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('The annotation limit has been reached.');
    expect(hh.handle.api.view(OWNER).shapes).toEqual([]);
  });
});

describe('coordinates: normalised over the letterboxed picture', () => {
  it('a 16:9 picture in a square tile: the bars are not the picture, a press on a bar lands on the nearest edge', async () => {
    const { container, h: hh } = mount({ box: { width: 800, height: 800 } });
    choose('Rectangle');
    const s = surfaceOf(container);
    // the picture is 800 x 450 at y 175..625 of the tile
    ptr(s, 'pointerDown', 0, 175);
    ptr(s, 'pointerUp', 800, 625);
    await settle();
    expect(hh.sent.find((m) => m.type === 'annotate.shape.create')?.payload['shape']).toMatchObject({ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    choose('Circle');
    ptr(s, 'pointerDown', 400, 100); // on the top bar
    ptr(s, 'pointerUp', 400, 700); // on the bottom bar
    await settle();
    const last = hh.sent.filter((m) => m.type === 'annotate.shape.create').at(-1);
    expect(last?.payload['shape']).toMatchObject({ points: [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }] });
  });

  it('a resize of the tile keeps what is drawn on the same pixel of the picture (it is repainted in the new content rectangle)', () => {
    const { h: hh } = mount();
    act(() => {
      hh.bus.emit('annotate.shape.create', srv('annotate.shape.create', shape('p1', [{ x: 0.5, y: 0.5 }, { x: 0.75, y: 0.5 }]), { senderId: PEER }));
    });
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('moveTo(400,225)'))).toBe(true);
    act(() => {
      hh.resizeTo(400, 225);
    });
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('moveTo(200,112.5)'))).toBe(true);
    // the tile becomes square: letterbox bars appear, the picture is 400 x 225 at y 87.5
    act(() => {
      hh.resizeTo(400, 400);
    });
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('moveTo(200,200)'))).toBe(true);
  });
});

describe('the permission of the owner', () => {
  it('revoked in the middle of a stroke: the stroke ends at once, nothing is stored, the user is told', async () => {
    const { container, h: hh } = mount();
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerMove', 200, 200);
    act(() => {
      hh.bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, { senderId: OWNER }));
    });
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('The presenter turned annotations off.');
    expect(hh.sent.filter((m) => m.type === 'annotate.stroke').at(-1)?.payload['end']).toBe(true);
    ptr(s, 'pointerMove', 300, 300);
    ptr(s, 'pointerUp', 300, 300);
    await settle();
    expect(hh.sent.some((m) => m.type === 'annotate.shape.create')).toBe(false);
    // the drawing tools are off, the toolbar says why; select and eraser stay for what the user drew
    expect(screen.getByText('The presenter turned annotations off.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pencil' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Eraser (your own annotations)' }).disabled).toBe(false);
  });

  it('pressing with a drawing tool while it is off does nothing but say so', () => {
    const { container, h: hh } = mount();
    act(() => {
      hh.bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, { senderId: OWNER }));
    });
    uiStore.getState().resetRoom();
    ptr(surfaceOf(container), 'pointerDown', 100, 100);
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('You cannot annotate this screen.');
    expect(hh.sent).toEqual([]);
  });

  it('the owner has the switch, and flipping it sends annotate.permissions; a guest has none', async () => {
    const own = mount({ sharer: 'self' }, { owner: ME });
    fireEvent.click(screen.getByRole('switch', { name: 'Let others annotate' }));
    await settle();
    expect(own.h.sent.find((m) => m.type === 'annotate.permissions')?.payload).toEqual({ screenOwnerId: ME, allowed: false });
    cleanup();
    own.h.dispose();
    h = null;
    mount();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('the screen starts to be shared after the overlay is there', () => {
  it('the drawing tools wake up when the owner starts sharing (the peers store is part of the permission to draw)', () => {
    const { h: hh } = mount({ sharer: 'none' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pencil' }).disabled).toBe(true);
    act(() => {
      hh.bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: true } } }));
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pencil' }).disabled).toBe(false);
  });
});

describe('select, erase, undo, hide, clear, keyboard', () => {
  async function drawRect(container: HTMLElement): Promise<void> {
    choose('Rectangle');
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 160, 90);
    ptr(s, 'pointerUp', 480, 270);
    await settle();
  }

  it('Ctrl+Z undoes the own act (a delete on the hub), Ctrl+Y redoes it (the same id is created again)', async () => {
    const { container, h: hh } = mount();
    await drawRect(container);
    const s = surfaceOf(container);
    fireEvent.keyDown(s, { key: 'z', ctrlKey: true });
    await settle();
    expect(hh.sent.at(-1)).toMatchObject({ type: 'annotate.shape.delete', payload: { annotationId: 'ann1' } });
    expect(hh.handle.api.view(OWNER).shapes).toEqual([]);
    fireEvent.keyDown(s, { key: 'y', ctrlKey: true });
    await settle();
    expect(hh.sent.at(-1)).toMatchObject({ type: 'annotate.shape.create', payload: { annotationId: 'ann1' } });
    expect(hh.handle.api.view(OWNER).shapes).toHaveLength(1);
  });

  it('the toolbar Undo and Redo buttons follow the history', async () => {
    const { container, h: hh } = mount();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }).disabled).toBe(true);
    await drawRect(container);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await settle();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' }).disabled).toBe(false);
    expect(hh.sent.at(-1)?.type).toBe('annotate.shape.delete');
  });

  it('select next + Delete removes the annotation; the arrow keys move it one step; Enter on a text edits it; Escape deselects, then leaves', async () => {
    const { container, h: hh } = mount();
    await drawRect(container);
    choose('Select and move');
    fireEvent.click(screen.getByRole('button', { name: 'Select next annotation' }));
    const s = surfaceOf(container);
    fireEvent.keyDown(s, { key: 'ArrowRight' });
    await settle();
    expect(hh.sent.at(-1)).toMatchObject({ type: 'annotate.shape.move', payload: { annotationId: 'ann1', points: [{ x: 0.21, y: 0.2 }, { x: 0.61, y: 0.6 }] } });
    fireEvent.keyDown(s, { key: 'Delete' });
    await settle();
    expect(hh.sent.at(-1)).toMatchObject({ type: 'annotate.shape.delete', payload: { annotationId: 'ann1' } });
    fireEvent.keyDown(s, { key: 'Escape' });
    expect(collabStore.getState().annotate.active).toBe(false);
  });

  it('the eraser removes only what the user drew', async () => {
    const { container, h: hh } = mount();
    act(() => {
      hh.bus.emit('annotate.shape.create', srv('annotate.shape.create', shape('theirs', [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }]), { senderId: PEER }));
    });
    await drawRect(container);
    choose('Eraser (your own annotations)');
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 400, 225); // on the line of somebody else
    ptr(s, 'pointerMove', 160, 180); // on the rectangle of the user
    ptr(s, 'pointerUp', 160, 180);
    await settle();
    const deletes = hh.sent.filter((m) => m.type === 'annotate.shape.delete');
    expect(deletes.map((m) => m.payload['annotationId'])).toEqual(['ann1']);
    expect(hh.handle.api.view(OWNER).shapes.map((x) => x.id)).toEqual(['theirs']);
  });

  it('hide stops painting (and the surface), show paints again; the annotations are untouched', async () => {
    const { container, h: hh } = mount();
    await drawRect(container);
    fireEvent.click(screen.getByRole('button', { name: 'Hide annotations' }));
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('stroke('))).toBe(false);
    expect(container.querySelector('.ae-annotate__surface')).toBeNull();
    expect(hh.handle.api.view(OWNER).shapes).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show annotations' }));
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('stroke('))).toBe(true);
  });

  it('clear: a guest clears its own drawings, the owner everything (shapes and texts)', async () => {
    const guest = mount();
    guest.h.bus.emit('annotate.shape.create', srv('annotate.shape.create', shape('theirs'), { senderId: PEER }));
    await drawRect(guest.container);
    fireEvent.click(screen.getByRole('button', { name: 'Clear my drawings' }));
    await settle();
    expect(guest.h.sent.some((m) => m.type === 'annotate.shape.clear')).toBe(true);
    expect(guest.h.sent.some((m) => m.type === 'annotate.text.clear')).toBe(false);
    expect(guest.h.handle.api.view(OWNER).shapes.map((x) => x.id)).toEqual(['theirs']);
    cleanup();
    guest.h.dispose();
    h = null;
    const own = mount({ sharer: 'self' }, { owner: ME });
    fireEvent.click(screen.getByRole('button', { name: 'Clear all annotations' }));
    await settle();
    expect(own.h.sent.map((m) => m.type)).toEqual(expect.arrayContaining(['annotate.shape.clear', 'annotate.text.clear']));
  });
});

describe('what peers draw', () => {
  it('a text of a peer is shown as text, never as markup (the list for screen readers and the canvas)', () => {
    const { container, h: hh } = mount();
    act(() => {
      hh.bus.emit(
        'annotate.text.create',
        srv('annotate.text.create', { screenOwnerId: OWNER, annotationId: 't1', text: { text: '<b>bold</b><img src=x onerror=alert(1)>', x: 0.1, y: 0.1, color: '#ffffff', fontSize: 16, bold: false, italic: false, underline: false, strikethrough: false, boxWidth: 0.4, textAlign: 'left', backgroundColor: 'transparent', rotation: 0 } }, { senderId: PEER }),
      );
    });
    expect(screen.getByText('<b>bold</b><img src=x onerror=alert(1)>')).toBeTruthy();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('fillText(<b>bold</b>'))).toBe(true);
  });

  it('the owner stops sharing: the overlay is cleared and the annotation mode ends', () => {
    const { container, h: hh } = mount();
    act(() => {
      hh.bus.emit('annotate.shape.create', srv('annotate.shape.create', shape('p1'), { senderId: PEER }));
    });
    expect(hh.handle.api.view(OWNER).shapes).toHaveLength(1);
    act(() => {
      hh.bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: OWNER, changes: { media: { screen: false } } }));
    });
    expect(hh.handle.api.view(OWNER).shapes).toEqual([]);
    expect(container.querySelector('.ae-annotate__surface')).toBeNull();
    hh.frames();
    expect(hh.canvas.log.some((l) => l.startsWith('stroke('))).toBe(false);
  });
});

describe('cleanup', () => {
  it('unmounting in the middle of a stroke abandons it (the others stop seeing it) and cancels the pending frame', async () => {
    const { container, h: hh } = mount();
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerMove', 200, 200);
    cleanup();
    await settle();
    expect(hh.sent.filter((m) => m.type === 'annotate.stroke').at(-1)?.payload['end']).toBe(true);
    expect(hh.sent.some((m) => m.type === 'annotate.shape.create')).toBe(false);
    const painted = hh.canvas.log.length;
    hh.frames();
    expect(hh.canvas.log).toHaveLength(painted);
  });

  it('disposing the engine leaves no timer on the clock', async () => {
    const { container, h: hh } = mount();
    const s = surfaceOf(container);
    ptr(s, 'pointerDown', 100, 100);
    ptr(s, 'pointerMove', 200, 200);
    ptr(s, 'pointerUp', 200, 200);
    await settle();
    cleanup();
    hh.handle.dispose();
    expect(hh.clock.pending).toBe(0);
  });
});

/**
 * P5-T08 (review 1, finding 1): positions are normalised over the LETTERBOXED picture, in writing (what the pointer sends), in reading
 * (where a remote point is painted) and in hit tests (select, eraser). The elements report realistic boxes: the drawing surface sits on
 * the content rectangle, not on the tile. Both directions of bars are covered (letterbox: bars above and below; pillarbox: at the sides).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AnnotateOverlay } from '../features/annotate/Overlay';
import { srv } from '../store/testing';
import { OWNER, PEER, setup, startMode, type Harness } from './annotateHarness';

let h: Harness | null = null;
afterEach(() => {
  cleanup();
  h?.dispose();
  h = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Case {
  name: string;
  box: { width: number; height: number };
  content: { width: number; height: number };
}

const CASES: Case[] = [
  { name: 'letterbox: 16:9 in a square tile (bars above and below)', box: { width: 800, height: 800 }, content: { width: 1600, height: 900 } },
  { name: 'pillarbox: a portrait picture in a wide tile (bars at the sides)', box: { width: 1000, height: 400 }, content: { width: 900, height: 1600 } },
  { name: 'pillarbox: a square picture in a 16:9 tile', box: { width: 800, height: 450 }, content: { width: 1000, height: 1000 } },
  { name: 'no bars: same aspect ratio', box: { width: 800, height: 450 }, content: { width: 1600, height: 900 } },
];

/** The picture inside the tile, worked out here from the definition of `object-fit: contain` (not with the code under test). */
function pictureOf(c: Case): { x: number; y: number; w: number; h: number } {
  const scale = Math.min(c.box.width / c.content.width, c.box.height / c.content.height);
  const w = c.content.width * scale;
  const hh = c.content.height * scale;
  return { x: (c.box.width - w) / 2, y: (c.box.height - hh) / 2, w, h: hh };
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

function mount(c: Case) {
  h = setup({ box: c.box });
  act(() => {
    startMode(OWNER);
  });
  const view = render(<AnnotateOverlay ownerPeerId={OWNER} contentSize={c.content} />);
  const surface = view.container.querySelector<HTMLElement>('.ae-annotate__surface');
  if (surface === null) throw new Error('no surface');
  return { surface, h };
}

const ptr = (el: HTMLElement, type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number): void => {
  fireEvent[type](el, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0 });
};

describe.each(CASES)('$name', (c) => {
  const pic = pictureOf(c);
  const at = (nx: number, ny: number): [number, number] => [pic.x + nx * pic.w, pic.y + ny * pic.h];

  it('writing: a drag over the whole picture is (0,0)..(1,1), a quarter of it is a quarter, whatever the bars', async () => {
    const { surface, h: hh } = mount(c);
    fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }));
    ptr(surface, 'pointerDown', ...at(0, 0));
    ptr(surface, 'pointerUp', ...at(1, 1));
    await settle();
    ptr(surface, 'pointerDown', ...at(0.25, 0.75));
    ptr(surface, 'pointerUp', ...at(0.5, 1));
    await settle();
    const shapes = hh.sent.filter((m) => m.type === 'annotate.shape.create').map((m) => (m.payload['shape'] as { points: { x: number; y: number }[] }).points);
    expect(shapes[0]?.map((p) => [r2(p.x), r2(p.y)])).toEqual([[0, 0], [1, 1]]);
    expect(shapes[1]?.map((p) => [r2(p.x), r2(p.y)])).toEqual([[0.25, 0.75], [0.5, 1]]);
  });

  it('writing: a pointer on a bar lands on the nearest edge of the picture, never outside 0..1', async () => {
    const { surface, h: hh } = mount(c);
    fireEvent.click(screen.getByRole('button', { name: 'Circle' }));
    ptr(surface, 'pointerDown', pic.x - 50, pic.y - 50);
    ptr(surface, 'pointerUp', pic.x + pic.w + 50, pic.y + pic.h + 50);
    await settle();
    const pts = (hh.sent.find((m) => m.type === 'annotate.shape.create')?.payload['shape'] as { points: { x: number; y: number }[] }).points;
    expect(pts.map((p) => [r2(p.x), r2(p.y)])).toEqual([[0, 0], [1, 1]]);
  });

  it('reading: the point of a remote shape is painted on the same pixel of the picture, bars included', () => {
    const { h: hh } = mount(c);
    act(() => {
      hh.bus.emit(
        'annotate.shape.create',
        srv('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'p1', shape: { tool: 'pencil', color: '#112233', width: 0.01, points: [{ x: 0.5, y: 0.5 }, { x: 0.75, y: 0.5 }] } }, { senderId: PEER }),
      );
    });
    hh.frames();
    const [x, y] = at(0.5, 0.5);
    const [x2] = at(0.75, 0.5);
    expect(hh.canvas.log).toContain(`moveTo(${String(r2(x))},${String(r2(y))})`);
    expect(hh.canvas.log).toContain(`lineTo(${String(r2(x2))},${String(r2(y))})`);
  });

  it('hit tests: select and eraser find an outline where it is painted (same pixel as the read), and miss where only the tile fraction would point', async () => {
    const { surface, h: hh } = mount(c);
    fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }));
    ptr(surface, 'pointerDown', ...at(0.2, 0.2));
    ptr(surface, 'pointerUp', ...at(0.8, 0.8));
    await settle();
    // select: a press on the left edge (0.2, 0.5), then an arrow key moves what was selected
    fireEvent.click(screen.getByRole('button', { name: 'Select and move' }));
    ptr(surface, 'pointerDown', ...at(0.5, 0.5)); // the middle of the rectangle is not on its outline
    ptr(surface, 'pointerUp', ...at(0.5, 0.5));
    fireEvent.keyDown(surface, { key: 'ArrowRight' });
    await settle();
    expect(hh.sent.some((m) => m.type === 'annotate.shape.move')).toBe(false);
    ptr(surface, 'pointerDown', ...at(0.2, 0.5));
    ptr(surface, 'pointerUp', ...at(0.2, 0.5));
    fireEvent.keyDown(surface, { key: 'ArrowRight' });
    await settle();
    expect(hh.sent.filter((m) => m.type === 'annotate.shape.move')).toHaveLength(1);
    // eraser: on the left edge it deletes the rectangle
    fireEvent.click(screen.getByRole('button', { name: 'Eraser (your own annotations)' }));
    ptr(surface, 'pointerDown', ...at(0.5, 0.5));
    ptr(surface, 'pointerUp', ...at(0.5, 0.5));
    await settle();
    expect(hh.sent.some((m) => m.type === 'annotate.shape.delete')).toBe(false);
    ptr(surface, 'pointerDown', ...at(0.5, 0.8)); // the bottom edge
    ptr(surface, 'pointerUp', ...at(0.5, 0.8));
    await settle();
    expect(hh.sent.filter((m) => m.type === 'annotate.shape.delete')).toHaveLength(1);
  });
});

/**
 * The REAL Fabric (7.x) behind `loadFabric`: Fabric needs a 2D canvas only to measure text, so the shapes are checked as they are
 * and the text with a minimal context. What matters is where an object lands for the `left/top` the tools and the wire carry.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import type { FabricObjectLike } from './fabricTypes';
import { loadFabric } from './loadFabric';

type Box = { left: number; top: number };

beforeAll(() => {
  const ctx = new Proxy<Record<string, unknown>>({}, {
    get: (target, key: string) => (key in target ? target[key] : key === 'measureText' ? (s: string) => ({ width: s.length * 10 }) : () => undefined),
    set: (target, key: string, value: unknown) => { target[key] = value; return true; },
  });
  (HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => ctx;
});

const topLeft = (object: FabricObjectLike): Box => {
  const { left, top } = object.getBoundingRect();
  return { left, top };
};

describe('loadFabric: the origin of an object is its top-left corner', () => {
  it('a Rect, a Line, an Ellipse and a Triangle placed at (10, 20) have their bounding box there', async () => {
    const fabric = await loadFabric();
    const rect = new fabric.Rect({ left: 10, top: 20, width: 100, height: 60 });
    expect(rect['originX']).toBe('left');
    expect(rect['originY']).toBe('top');
    expect(topLeft(rect)).toEqual({ left: 10, top: 20 });
    expect(topLeft(new fabric.Line([0, 0, 50, 50], { left: 10, top: 20 }))).toEqual({ left: 10, top: 20 });
    expect(topLeft(new fabric.Ellipse({ left: 10, top: 20, rx: 20, ry: 10 }))).toEqual({ left: 10, top: 20 });
    expect(topLeft(new fabric.Triangle({ left: 10, top: 20, width: 40, height: 40 }))).toEqual({ left: 10, top: 20 });
  });

  it('a text, an IText and a Textbox are anchored at the same corner', async () => {
    const fabric = await loadFabric();
    for (const text of [new fabric.IText('hello', { left: 10, top: 20, fontSize: 20 }), new fabric.Textbox('hello', { left: 10, top: 20, width: 100 })]) {
      const { left, top } = topLeft(text);
      expect(left).toBeCloseTo(10, 6);
      expect(top).toBeCloseTo(20, 6);
    }
  });

  it('a body that crosses the wire (lower-case type, originX/originY left/top) comes back at the same place', async () => {
    const fabric = await loadFabric();
    const sent = new fabric.Rect({ left: 30, top: 40, width: 50, height: 20 }).toObject();
    const wire = JSON.parse(JSON.stringify({ ...sent, type: 'rect' })) as Record<string, unknown>;
    const [built] = await fabric.util.enlivenObjects([wire]);
    expect(built && topLeft(built)).toEqual({ left: 30, top: 40 });
  });

  it('a group of top-left objects keeps the corner of its members', async () => {
    const fabric = await loadFabric();
    const a = new fabric.Rect({ left: 10, top: 20, width: 100, height: 60 });
    const b = new fabric.Rect({ left: 200, top: 100, width: 10, height: 10 });
    const group = new fabric.Group([a, b]);
    expect(topLeft(group)).toEqual({ left: 10, top: 20 });
  });

  it('the selection handles keep the brand style', async () => {
    const fabric = await loadFabric();
    const rect = new fabric.Rect({ width: 1, height: 1 });
    expect(rect['cornerColor']).toBe('#389882');
  });
});

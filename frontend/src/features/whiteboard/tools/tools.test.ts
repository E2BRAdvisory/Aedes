import { describe, expect, it } from 'vitest';

import { WhiteboardBridge } from '../bridge';
import { DEFAULT_STYLE, MIN_DRAG, NOTE_COLORS, STROKE_WIDTHS, TOOL_IDS, VANISH_MS, type ToolStyle } from '../constants';
import { PersonalHistory } from '../history';
import type { FakeCanvas} from '../testing';
import { createFakeFabric, FakeObject, FakeWhiteboardApi, pointerAt, settle } from '../testing';
import { arrowPath } from './arrow';
import { createTools, type Tool } from './index';

function rig(style: ToolStyle = DEFAULT_STYLE) {
  const fabric = createFakeFabric();
  const api = new FakeWhiteboardApi();
  const canvas = new fabric.Canvas(document.createElement('canvas')) as unknown as FakeCanvas;
  const history = new PersonalHistory();
  const bridge = new WhiteboardBridge({ canvas, fabric, api, history, notify: () => undefined });
  bridge.start();
  const tools = createTools();
  const timers: { ms: number; fn: () => void }[] = [];
  let current = style;
  const ctx = { canvas, fabric, bridge, style: () => current, after: (ms: number, fn: () => void) => { timers.push({ ms, fn }); } };
  const use = (id: (typeof TOOL_IDS)[number]): Tool => {
    for (const other of Object.values(tools)) other.deactivate();
    const tool = tools[id];
    bridge.setInteraction(tool.interaction);
    tool.activate(ctx);
    return tool;
  };
  return { fabric, api, canvas, history, bridge, tools, timers, use, setStyle: (s: ToolStyle) => { current = s; } };
}

const drag = (t: ReturnType<typeof rig>, from: [number, number], to: [number, number], shift = false): void => {
  t.canvas.fire('mouse:down', pointerAt(...from));
  t.canvas.fire('mouse:move', pointerAt(...to, { shiftKey: shift }));
  t.canvas.fire('mouse:up', pointerAt(...to, { shiftKey: shift }));
};

describe('the tool set', () => {
  it('has one tool per id, each with the interaction mode its gestures need', () => {
    const t = createTools();
    expect(Object.keys(t).sort()).toEqual([...TOOL_IDS].sort());
    for (const id of TOOL_IDS) expect(t[id].id).toBe(id);
    expect(t.select.interaction).toBe('edit');
    expect(t.eraser.interaction).toBe('erase');
    expect(t.pencil.interaction).toBe('draw');
  });
});

describe('pencil', () => {
  it('draws with the toolbar colour and width, sends the stroke as an object, and stops listening when switched off', async () => {
    const t = rig({ stroke: '#C86D51', fill: null, size: 2 });
    t.use('pencil');
    expect(t.canvas.isDrawingMode).toBe(true);
    expect(t.canvas.freeDrawingBrush).toMatchObject({ color: '#C86D51', width: STROKE_WIDTHS[2] });
    const path = new FakeObject('path', { path: 'M 0 0 L 5 5' });
    t.canvas.add(path);
    t.canvas.fire('path:created', { path });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object['type']).toBe('path');
    expect(path.selectable).toBe(false);
    t.tools.pencil.deactivate();
    expect(t.canvas.isDrawingMode).toBe(false);
    t.canvas.fire('path:created', { path: new FakeObject('path') });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
  });

  it('follows a change of colour while active', () => {
    const t = rig();
    t.use('pencil');
    t.setStyle({ stroke: '#389882', fill: null, size: 0 });
    t.tools.pencil.styleChanged?.();
    expect(t.canvas.freeDrawingBrush).toMatchObject({ color: '#389882', width: STROKE_WIDTHS[0] });
  });
});

describe('vanishing pen (local, not persisted: nothing of the stroke travels)', () => {
  it('sends no upsert and no remove, is not part of the board or of the history, and fades after the delay', async () => {
    const t = rig();
    t.use('vanishing');
    const path = new FakeObject('path', { path: 'M 0 0 L 9 9' });
    t.canvas.add(path);
    t.canvas.fire('path:created', { path });
    await settle();
    expect(t.api.calls.upserts).toEqual([]);
    expect(t.api.calls.removes).toEqual([]);
    expect(t.bridge.isBoardObject(path)).toBe(false);
    expect(t.history.canUndo).toBe(false);
    expect(t.canvas.getObjects()).toContain(path);
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]?.ms).toBe(VANISH_MS);
    t.timers[0]?.fn();
    expect(t.canvas.getObjects()).not.toContain(path);
    expect(t.api.calls.removes).toEqual([]);
  });
});

describe('eraser', () => {
  it('removes the object under the pointer, and each one it drags across; objects the board does not own are ignored', async () => {
    const t = rig();
    t.api.seed('a', { type: 'rect' });
    t.api.seed('b', { type: 'rect' });
    t.api.seed('c', { type: 'rect' });
    t.bridge.start();
    // the bridge already started in rig(): rebuild from the model
    await t.bridge.refresh('a');
    await t.bridge.refresh('b');
    await t.bridge.refresh('c');
    t.use('eraser');
    const [a, b] = [t.bridge.objectOf('a') as FakeObject, t.bridge.objectOf('b') as FakeObject];
    const stranger = new FakeObject('rect');
    t.canvas.fire('mouse:move', pointerAt(1, 1, { target: a }));
    expect(t.api.calls.removes).toEqual([]);
    t.canvas.fire('mouse:down', pointerAt(1, 1, { target: a }));
    t.canvas.fire('mouse:move', pointerAt(2, 2, { target: stranger }));
    t.canvas.fire('mouse:move', pointerAt(3, 3, { target: b }));
    t.canvas.fire('mouse:up', pointerAt(3, 3));
    t.canvas.fire('mouse:move', pointerAt(4, 4, { target: t.bridge.objectOf('c') as FakeObject }));
    await settle();
    expect(t.api.calls.removes).toEqual(['a', 'b']);
  });
});

describe('shapes', () => {
  const cases: { tool: (typeof TOOL_IDS)[number]; type: string; check: (o: Record<string, unknown>) => void }[] = [
    { tool: 'line', type: 'line', check: (o) => { expect([o['x1'], o['y1'], o['x2'], o['y2']]).toEqual([10, 10, 110, 60]); } },
    { tool: 'arrow', type: 'path', check: (o) => { expect(String(o['path'])).toMatch(/^M 10\.00 10\.00 L 110\.00 60\.00 M .+ L 110\.00 60\.00 L /); } },
    { tool: 'rect', type: 'rect', check: (o) => { expect([o['left'], o['top'], o['width'], o['height']]).toEqual([10, 10, 100, 50]); } },
    { tool: 'diamond', type: 'polygon', check: (o) => { expect(o['points']).toEqual([{ x: 60, y: 10 }, { x: 110, y: 35 }, { x: 60, y: 60 }, { x: 10, y: 35 }]); } },
    { tool: 'triangle', type: 'triangle', check: (o) => { expect([o['left'], o['top'], o['width'], o['height']]).toEqual([10, 10, 100, 50]); } },
    { tool: 'circle', type: 'ellipse', check: (o) => { expect([o['left'], o['top'], o['rx'], o['ry']]).toEqual([10, 10, 50, 25]); } },
    { tool: 'frame', type: 'rect', check: (o) => { expect(o['strokeDashArray']).toEqual([14, 8]); } },
  ];

  for (const c of cases) {
    it(`${c.tool}: previews while dragging (not on the board), sends ONE ${c.type} on release`, async () => {
      const t = rig({ stroke: '#389882', fill: '#C86D51', size: 1 });
      t.use(c.tool);
      t.canvas.fire('mouse:down', pointerAt(10, 10));
      t.canvas.fire('mouse:move', pointerAt(60, 30));
      t.canvas.fire('mouse:move', pointerAt(110, 60));
      expect(t.canvas.getObjects()).toHaveLength(1);
      expect(t.api.calls.upserts).toHaveLength(0);
      t.canvas.fire('mouse:up', pointerAt(110, 60));
      await settle();
      expect(t.canvas.getObjects()).toHaveLength(1);
      expect(t.api.calls.upserts).toHaveLength(1);
      const sent = t.api.calls.upserts[0]?.object ?? {};
      expect(sent['type']).toBe(c.type);
      expect(sent['stroke']).toBe('#389882');
      expect(sent['strokeWidth']).toBe(STROKE_WIDTHS[1]);
      c.check(sent);
    });
  }

  it('closed shapes take the fill colour (frame never), open ones are never filled', async () => {
    const t = rig({ stroke: '#121417', fill: '#C86D51', size: 1 });
    for (const id of ['rect', 'circle', 'diamond', 'triangle', 'line', 'arrow', 'frame'] as const) {
      t.use(id);
      drag(t, [0, 0], [80, 80]);
    }
    await settle();
    expect(t.api.calls.upserts.map((u) => u.object['fill'])).toEqual(['#C86D51', '#C86D51', '#C86D51', '#C86D51', 'transparent', 'transparent', 'transparent']);
  });

  it('a click or a drag shorter than the minimum draws nothing, and the preview is gone', async () => {
    const t = rig();
    t.use('rect');
    drag(t, [10, 10], [10 + MIN_DRAG - 1, 10]);
    await settle();
    expect(t.api.calls.upserts).toHaveLength(0);
    expect(t.canvas.getObjects()).toHaveLength(0);
  });

  it('Shift keeps a rectangle square and a circle round; dragging up and to the left works', async () => {
    const t = rig();
    t.use('rect');
    drag(t, [100, 100], [40, 90], true);
    await settle();
    expect(t.api.calls.upserts[0]?.object).toMatchObject({ left: 40, top: 40, width: 60, height: 60 });
    t.use('circle');
    drag(t, [0, 0], [100, 40], true);
    await settle();
    expect(t.api.calls.upserts[1]?.object).toMatchObject({ rx: 50, ry: 50 });
  });

  it('switching tool in the middle of a drag drops the preview and draws nothing', async () => {
    const t = rig();
    const tool = t.use('rect');
    t.canvas.fire('mouse:down', pointerAt(0, 0));
    t.canvas.fire('mouse:move', pointerAt(50, 50));
    expect(t.canvas.getObjects()).toHaveLength(1);
    tool.deactivate();
    expect(t.canvas.getObjects()).toHaveLength(0);
    t.canvas.fire('mouse:up', pointerAt(50, 50));
    await settle();
    expect(t.api.calls.upserts).toHaveLength(0);
  });

  it('the arrow head sits at the release point: two barbs back from the tip', () => {
    const path = arrowPath(0, 0, 100, 0, 5);
    const nums = path.match(/-?\d+\.\d+/g)?.map(Number) ?? [];
    // M x1 y1 L x2 y2 M bx1 by1 L x2 y2 L bx2 by2
    expect(nums.slice(0, 4)).toEqual([0, 0, 100, 0]);
    expect(nums[4]).toBeLessThan(100);
    expect(nums[8]).toBeLessThan(100);
    expect(nums[5]).toBeCloseTo(-(nums[9] ?? 0), 5);
  });
});

describe('text and sticky note', () => {
  it('a click makes a text and starts editing it; nothing is sent until the editing ends with something in it', async () => {
    const t = rig();
    t.use('text');
    t.canvas.fire('mouse:down', pointerAt(30, 40));
    const text = t.canvas.getObjects()[0] as FakeObject;
    expect(text.type).toBe('i-text');
    expect(text.isEditing).toBe(true);
    expect(t.canvas.getActiveObject()).toBe(text);
    expect(t.api.calls.upserts).toHaveLength(0);
    text.set({ text: 'hello' });
    t.canvas.fire('text:editing:exited', { target: text });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object).toMatchObject({ type: 'i-text', text: 'hello', left: 30, top: 40 });
  });

  it('a press inside the text being edited positions its caret instead of making another text', () => {
    const t = rig();
    t.use('text');
    t.canvas.fire('mouse:down', pointerAt(30, 40));
    const text = t.canvas.getObjects()[0] as FakeObject;
    t.canvas.fire('mouse:down', pointerAt(31, 41, { target: text }));
    expect(t.canvas.getObjects()).toHaveLength(1);
  });

  it('a sticky note is one textbox with a background colour (a note colour), dark ink and padding', async () => {
    const t = rig({ stroke: '#121417', fill: NOTE_COLORS[2] ?? null, size: 1 });
    t.use('note');
    t.canvas.fire('mouse:down', pointerAt(5, 6));
    const note = t.canvas.getObjects()[0] as FakeObject;
    note.set({ text: 'remember' });
    t.canvas.fire('text:editing:exited', { target: note });
    await settle();
    expect(t.api.calls.upserts[0]?.object).toMatchObject({ type: 'textbox', backgroundColor: NOTE_COLORS[2], text: 'remember' });
    // a fill that is not a note colour falls back to the first note colour
    t.setStyle({ stroke: '#121417', fill: '#C86D51', size: 1 });
    t.canvas.fire('mouse:down', pointerAt(5, 6));
    const second = t.canvas.getObjects().at(-1) as FakeObject;
    expect(second['backgroundColor']).toBe(NOTE_COLORS[0]);
  });
});

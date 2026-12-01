import { describe, expect, it, vi } from 'vitest';

import { annotateTimings, type StrokeStream } from '../../../app/services';
import { boxOf, clampDelta, distanceToSegment, distanceToShapePx, hitShape, outlineOf, topmost, translate } from './geometry';
import { startGesture } from './index';
import { penWidth } from './pen';
import { drawAnnotations } from './render';
import { MIN_SHAPE_SIZE } from './shapes';
import { cornersOf, hitText, layoutText, wrapText } from './textLayout';
import { ME, OTHER, OWNER, RECT, body, fakeApi, gestureCtx, measure, recorder, shape, text, viewOf } from './testing';
import { WIDTHS } from './types';

const THEME = { accent: 'ACCENT' };

describe('geometry', () => {
  it('outlines: rectangle is its box, diamond the middles of its sides, circle an ellipse inside the box, arrow a segment', () => {
    const two = (tool: 'rectangle' | 'diamond' | 'circle' | 'arrow') => outlineOf({ tool, points: [{ x: 0.6, y: 0.8 }, { x: 0.2, y: 0.4 }] });
    expect(two('rectangle')).toEqual({ closed: true, points: [{ x: 0.2, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.6, y: 0.8 }, { x: 0.2, y: 0.8 }] });
    expect(two('diamond').points).toEqual([{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.6000000000000001 }, { x: 0.4, y: 0.8 }, { x: 0.2, y: 0.6000000000000001 }].map((p) => ({ x: p.x, y: p.y })));
    const ellipse = two('circle').points;
    expect(Math.min(...ellipse.map((p) => p.x))).toBeCloseTo(0.2, 6);
    expect(Math.max(...ellipse.map((p) => p.y))).toBeCloseTo(0.8, 6);
    expect(two('arrow')).toEqual({ closed: false, points: [{ x: 0.6, y: 0.8 }, { x: 0.2, y: 0.4 }] });
    expect(boxOf({ x: 1, y: 0 }, { x: 0, y: 1 })).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
  });

  it('distance to a segment, and to a shape in pixels of the content', () => {
    expect(distanceToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(3);
    expect(distanceToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
    expect(distanceToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
    // a point 0.02 below a horizontal line in a content of 500 px high is 10 px away
    expect(distanceToShapePx({ tool: 'pencil', points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }] }, { x: 0.5, y: 0.52 }, RECT)).toBeCloseTo(10, 6);
  });

  it('hit: the outline of a rectangle is hit, its middle is not; a stroke is hit within the slop plus half its width', () => {
    const rect = shape('r', { tool: 'rectangle', width: 0.002, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] });
    expect(hitShape(rect, { x: 0.2, y: 0.5 }, RECT)).toBe(true);
    expect(hitShape(rect, { x: 0.5, y: 0.5 }, RECT)).toBe(false);
    const line = shape('l', { points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }], width: 0.01 });
    expect(hitShape(line, { x: 0.5, y: 0.5 + 12 / 500 }, RECT)).toBe(true); // 12 px away: 8 slop + 5 half width
    expect(hitShape(line, { x: 0.5, y: 0.5 + 14 / 500 }, RECT)).toBe(false);
  });

  it('topmost returns the last (the one painted on top) that matches', () => {
    expect(topmost([1, 2, 3, 4], (n) => n % 2 === 1)).toBe(3);
    expect(topmost([1, 2], () => false)).toBeUndefined();
  });

  it('clampDelta keeps every point of a moved annotation inside the picture; translate moves them', () => {
    const pts = [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.9 }];
    expect(clampDelta(pts, -0.5, 0.5).x).toBeCloseTo(-0.1, 9);
    expect(clampDelta(pts, -0.5, 0.5).y).toBeCloseTo(0.1, 9);
    expect(clampDelta(pts, 0.2, -0.1)).toEqual({ x: 0.2, y: -0.1 });
    expect(translate(pts, 0.1, 0)[1]).toEqual({ x: 0.6, y: 0.9 });
  });
});

describe('text layout', () => {
  it('wraps at the width of the box: words, newlines, and a word wider than a line is broken', () => {
    expect(wrapText('aaa bbb ccc', 70, 'f', measure)).toEqual(['aaa bbb', 'ccc']);
    expect(wrapText('one\ntwo', 1000, 'f', measure)).toEqual(['one', 'two']);
    expect(wrapText('abcdefghij', 40, 'f', measure)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapText('', 40, 'f', measure)).toEqual(['']);
  });

  it('the font scales with the width of the content, so a text keeps its proportion to the picture', () => {
    const small = layoutText(body(), { x: 0, y: 0, width: 640, height: 360 }, measure);
    const big = layoutText(body(), { x: 0, y: 0, width: 1280, height: 720 }, measure);
    expect(small.fontPx).toBe(8);
    expect(big.fontPx).toBe(16);
    expect(big.width).toBe(2 * small.width);
  });

  it('the box starts at x,y of the content (letterbox offset included) and has the height of its lines', () => {
    const l = layoutText(body({ x: 0.5, y: 0.5, boxWidth: 0.4 }), { x: 100, y: 50, width: 1000, height: 500 }, measure);
    expect([l.x, l.y, l.width]).toEqual([600, 300, 400]);
    expect(l.height).toBe(l.lines.length * l.lineHeight + 2 * l.padding);
  });

  it('hit test follows the rotation: a point inside the unrotated box can be outside the rotated one', () => {
    const l = layoutText(body({ x: 0.2, y: 0.4, boxWidth: 0.6, rotation: 45, text: 'x' }), RECT, measure);
    const corner = { x: l.x + 1, y: l.y + 1 }; // the top-left corner of the unrotated box
    expect(hitText(l, { x: l.x + l.width / 2, y: l.y + l.height / 2 })).toBe(true);
    expect(hitText({ ...l, angle: 0 }, corner)).toBe(true);
    expect(hitText(l, corner)).toBe(false);
    const c = cornersOf(l);
    expect(c).toHaveLength(4);
    const [c0, c1] = c;
    expect(Math.hypot((c0?.x ?? 0) - (c1?.x ?? 0), (c0?.y ?? 0) - (c1?.y ?? 0))).toBeCloseTo(l.width, 6);
  });
});

describe('render', () => {
  const at = (log: string[], what: string): number => log.findIndex((l) => l.startsWith(what));

  it('paints shapes and texts in storing order, whatever their kind', () => {
    const { ctx, log } = recorder();
    const view = viewOf({ shapes: [shape('a', { seq: 1 }), shape('c', { seq: 3, color: '#333333' })], texts: [text('b', { seq: 2 })] });
    drawAnnotations(ctx, view, RECT, { theme: THEME, now: 0 });
    const marks = log.filter((l) => l === 'strokeStyle=#ff0000' || l === 'strokeStyle=#333333' || l.startsWith('fillText'));
    expect(marks[0]).toBe('strokeStyle=#ff0000');
    expect(marks[1]).toContain('fillText(hello world');
    expect(marks[2]).toBe('strokeStyle=#333333');
  });

  it('a highlighter is translucent and a dot (two equal points) is a disc', () => {
    const { ctx, log } = recorder();
    drawAnnotations(ctx, viewOf({ shapes: [shape('h', { tool: 'highlighter', width: 0.03 })] }), RECT, { theme: THEME, now: 0 });
    expect(log).toContain('globalAlpha=0.35');
    expect(log).toContain('lineWidth=30'); // the stored width is the final one
    const dot = recorder();
    drawAnnotations(dot.ctx, viewOf({ shapes: [shape('d', { points: [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }] })] }), RECT, { theme: THEME, now: 0 });
    expect(dot.log.some((l) => l.startsWith('arc(500,250'))).toBe(true);
  });

  it('an arrow has a head; the text of a peer is drawn as text, never interpreted', () => {
    const { ctx, log } = recorder();
    drawAnnotations(ctx, viewOf({ shapes: [shape('a', { tool: 'arrow' })], texts: [text('t', { body: body({ text: '<img src=x onerror=alert(1)>' }) })] }), RECT, { theme: THEME, now: 0 });
    expect(log.filter((l) => l.startsWith('stroke(')).length).toBe(3); // the line and the two sides of the head
    expect(log.some((l) => l.startsWith('fillText(<img src=x onerror=alert(1)>'))).toBe(true);
  });

  it('text: background, alignment, underline and strike-through, rotation about the centre', () => {
    const { ctx, log } = recorder();
    drawAnnotations(ctx, viewOf({ texts: [text('t', { body: body({ backgroundColor: '#112233', textAlign: 'center', underline: true, strikethrough: true, rotation: 15, bold: true }) })] }), RECT, { theme: THEME, now: 0 });
    expect(log).toContain('fillStyle=#112233');
    expect(log).toContain('textAlign=center');
    expect(log.some((l) => l.startsWith('font=700 '))).toBe(true);
    expect(log.some((l) => l.startsWith('rotate(0.26'))).toBe(true);
    expect(log.filter((l) => l.startsWith('lineTo(')).length).toBe(2); // underline + strike line
  });

  it('vanishing ink fades over the last second; before that it is opaque; a faded one is not painted', () => {
    const stroke = { key: 1, owner: OWNER, drawer: OTHER, tool: 'vanishing' as const, color: '#ff00ff', width: 0.01, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], open: false, updatedAt: 0, expiresAt: 5000 };
    const draw = (now: number): string[] => {
      const r = recorder();
      drawAnnotations(r.ctx, viewOf({ strokes: [stroke] }), RECT, { theme: THEME, now });
      return r.log;
    };
    expect(draw(1000)).toContain('globalAlpha=1');
    expect(draw(4500)).toContain('globalAlpha=0.5');
    expect(draw(5000).some((l) => l.startsWith('stroke('))).toBe(false);
    expect(annotateTimings.fadeMs).toBe(1000);
  });

  it('the laser trail uses the accent and the age of each dot; a draft is drawn translucent', () => {
    const { ctx, log } = recorder();
    drawAnnotations(ctx, viewOf({ lasers: [{ owner: OWNER, drawer: OTHER, expiresAt: 2000, points: [{ x: 0.1, y: 0.1, at: 1000 }, { x: 0.2, y: 0.2, at: 1500 }] }], drafts: [{ owner: OWNER, id: 'd', drawer: OTHER, body: body({ text: 'typing' }), updatedAt: 0, expiresAt: 9 }] }), RECT, { theme: THEME, now: 1500 });
    expect(log).toContain('fillStyle=ACCENT');
    expect(log).toContain('globalAlpha=0.5'); // the first dot is half way through its second
    expect(log).toContain('globalAlpha=0.6');
    expect(log.some((l) => l.startsWith('fillText(typing'))).toBe(true);
  });

  it('the selection is a dashed outline in the accent; a ghost replaces the annotation it hides; an export has no live layer or selection', () => {
    const view = viewOf({ shapes: [shape('a')], strokes: [{ key: 1, owner: OWNER, drawer: OTHER, tool: 'pen', color: '#ff00ff', width: 0.01, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], open: true, updatedAt: 0, expiresAt: 9e9 }] });
    const sel = recorder();
    drawAnnotations(sel.ctx, view, RECT, { theme: THEME, now: 0, selected: 'a' });
    expect(sel.log).toContain('setLineDash(5,4)');
    expect(sel.log).toContain('strokeStyle=ACCENT');
    const exp = recorder();
    drawAnnotations(exp.ctx, view, RECT, { theme: THEME, now: 0, selected: 'a', live: false });
    expect(exp.log).not.toContain('setLineDash(5,4)');
    expect(exp.log.filter((l) => l === 'strokeStyle=#ff00ff')).toHaveLength(0);
    const ghost = recorder();
    drawAnnotations(ghost.ctx, view, RECT, { theme: THEME, now: 0, preview: { shapes: [shape('g', { color: '#abcdef' })], texts: [], hidden: new Set(['a']) } });
    expect(ghost.log).not.toContain('strokeStyle=#ff0000');
    expect(ghost.log).toContain('strokeStyle=#abcdef');
    expect(at(ghost.log, 'strokeStyle=#abcdef')).toBeGreaterThanOrEqual(0);
  });
});

describe('gestures', () => {
  const P = (x: number, y: number) => ({ x, y });

  it('pen: streams into the API with the width of the tool, stores on release, reports a refusal', async () => {
    const add = vi.fn();
    const cancel = vi.fn();
    const stream: StrokeStream = { add, finish: vi.fn(() => Promise.resolve({ ok: false as const, code: 'annotate.limit_reached' as const })), cancel };
    const beginStroke = vi.fn(() => stream);
    const { api } = fakeApi({ beginStroke });
    const ctx = gestureCtx(api, viewOf());
    const g = startGesture('highlighter', ctx, P(0.1, 0.1));
    g?.move(P(0.2, 0.2));
    await g?.end(P(0.3, 0.3));
    expect(beginStroke).toHaveBeenCalledWith(OWNER, { tool: 'highlighter', color: '#112233', width: WIDTHS.medium * 4 });
    expect(add).toHaveBeenCalledTimes(3);
    expect(ctx.failures).toEqual(['annotate.limit_reached']);
    startGesture('pencil', ctx, P(0, 0))?.cancel();
    expect(cancel).toHaveBeenCalled();
    expect(penWidth('pencil', 0.01)).toBe(0.01);
    expect(penWidth('highlighter', 0.02)).toBe(0.05); // never over the wire limit
  });

  it('pen: nothing starts when the user may not draw', () => {
    const { api } = fakeApi();
    expect(startGesture('pencil', gestureCtx(api, viewOf()), P(0.1, 0.1))).toBeNull();
    expect(startGesture('vanishing', gestureCtx(api, viewOf()), P(0.1, 0.1))).toBeNull();
  });

  it('laser: follows the pointer and ends with the last position; cancel ends it too', async () => {
    const { api, calls } = fakeApi();
    const g = startGesture('laser', gestureCtx(api, viewOf()), P(0.1, 0.1));
    g?.move(P(0.2, 0.2));
    await g?.end(P(0.3, 0.3));
    expect(calls).toEqual(['laser:{"x":0.1,"y":0.1}', 'laser:{"x":0.2,"y":0.2}', 'laserEnd:{"x":0.3,"y":0.3}']);
    startGesture('laser', gestureCtx(api, viewOf()), P(0.5, 0.5))?.cancel();
    expect(calls.at(-1)).toBe('laserEnd:{"x":0.5,"y":0.5}');
  });

  it.each(['circle', 'rectangle', 'diamond', 'arrow'] as const)('%s: a ghost while dragging, one createShape of two points on release', async (tool) => {
    const { api, calls } = fakeApi();
    const g = startGesture(tool, gestureCtx(api, viewOf()), P(0.2, 0.2));
    expect(g?.preview().shapes).toHaveLength(0); // nothing to show before it moves
    g?.move(P(0.6, 0.5));
    expect(g?.preview().shapes[0]).toMatchObject({ tool, points: [P(0.2, 0.2), P(0.6, 0.5)] });
    await g?.end(P(0.6, 0.5));
    expect(calls).toEqual([`createShape:[{"tool":"${tool}","color":"#112233","width":0.006,"points":[{"x":0.2,"y":0.2},{"x":0.6,"y":0.5}]}]`]);
  });

  it('a click with the shape tools makes no shape; a refusal is reported', async () => {
    const { api, calls } = fakeApi();
    const g = startGesture('rectangle', gestureCtx(api, viewOf()), P(0.2, 0.2));
    await g?.end(P(0.2 + MIN_SHAPE_SIZE / 2, 0.2));
    expect(calls).toEqual([]);
    const refusing = fakeApi({ createShape: vi.fn(() => Promise.resolve({ ok: false as const, code: 'annotate.forbidden' as const })) });
    const ctx = gestureCtx(refusing.api, viewOf());
    await startGesture('arrow', ctx, P(0, 0))?.end(P(0.5, 0.5));
    expect(ctx.failures).toEqual(['annotate.forbidden']);
  });

  it('text: a click opens the editor where it fell', async () => {
    const { api } = fakeApi();
    const ctx = gestureCtx(api, viewOf());
    await startGesture('text', ctx, P(0.3, 0.4))?.end(P(0.31, 0.41));
    expect(ctx.opened).toEqual([P(0.3, 0.4)]);
  });

  describe('select and move', () => {
    const line = shape('line', { points: [P(0.1, 0.5), P(0.5, 0.5)] });
    const note = text('note', { body: body({ x: 0.6, y: 0.2, boxWidth: 0.3 }) });

    it('a press on an annotation selects it; a drag shows a ghost and ONE move on release, clamped inside the picture', async () => {
      const { api, calls } = fakeApi();
      const ctx = gestureCtx(api, viewOf({ shapes: [line] }));
      const g = startGesture('select', ctx, P(0.3, 0.5));
      expect(ctx.chosen).toBe('line');
      g?.move(P(0.5, 0.6));
      expect(g?.preview().hidden.has('line')).toBe(true);
      expect(g?.preview().shapes[0]?.points[0]?.x).toBeCloseTo(0.3, 9);
      await g?.end(P(5, 0.6)); // far right: clamped so the shape stays on the picture
      expect(calls).toHaveLength(1);
      const sent = JSON.parse(calls[0]?.slice('moveShape:'.length) ?? '[]') as [string, { x: number; y: number }[]];
      expect(sent[0]).toBe('line');
      expect(sent[1][1]?.x).toBeCloseTo(1, 9);
      expect(sent[1][0]?.x).toBeCloseTo(0.6, 9);
    });

    it('moves a text with the position of its box', async () => {
      const { api, calls } = fakeApi();
      const ctx = gestureCtx(api, viewOf({ texts: [note] }));
      const g = startGesture('select', ctx, P(0.7, 0.2 + 0.01));
      expect(ctx.chosen).toBe('note');
      await g?.end(P(0.7, 0.31));
      expect(calls[0]).toMatch(/^moveText:\["note",\{"x":0\.6,"y":0\.3/);
      expect(g?.preview().texts[0]?.body.y).toBeCloseTo(0.3, 9);
    });

    it('a click only selects (no request); a press on nothing, or on what the user may not edit, deselects', async () => {
      const { api, calls } = fakeApi();
      const ctx = gestureCtx(api, viewOf({ shapes: [line] }));
      await startGesture('select', ctx, P(0.3, 0.5))?.end(P(0.3001, 0.5));
      expect(calls).toEqual([]);
      expect(ctx.chosen).toBe('line');
      startGesture('select', ctx, P(0.9, 0.9));
      expect(ctx.chosen).toBeNull();
      const noEdit = fakeApi({ canEdit: () => false });
      const ctx2 = gestureCtx(noEdit.api, viewOf({ shapes: [line] }));
      startGesture('select', ctx2, P(0.3, 0.5));
      expect(ctx2.chosen).toBeNull();
    });

    it('the topmost annotation wins where two overlap', () => {
      const { api } = fakeApi();
      const under = shape('under', { seq: 1, points: [P(0.1, 0.5), P(0.5, 0.5)] });
      const over = shape('over', { seq: 5, points: [P(0.1, 0.5), P(0.5, 0.5)] });
      const ctx = gestureCtx(api, viewOf({ shapes: [over, under] }));
      startGesture('select', ctx, P(0.3, 0.5));
      expect(ctx.chosen).toBe('over');
    });
  });

  describe('eraser', () => {
    it('erases only the annotations of the user, once each, along the whole drag, and waits for the requests', async () => {
      const { api, calls } = fakeApi();
      const mine = shape('mine', { points: [P(0.1, 0.5), P(0.9, 0.5)] });
      const theirs = shape('theirs', { drawer: OTHER, points: [P(0.1, 0.2), P(0.9, 0.2)] });
      const note = text('note', { body: body({ x: 0.1, y: 0.7, boxWidth: 0.3 }) });
      const ctx = gestureCtx(api, viewOf({ shapes: [mine, theirs], texts: [note] }));
      const g = startGesture('eraser', ctx, P(0.3, 0.5));
      g?.move(P(0.4, 0.5));
      g?.move(P(0.3, 0.2)); // over somebody else's: nothing
      g?.move(P(0.15, 0.7 + 0.02));
      await g?.end(P(0.15, 0.7 + 0.02));
      expect(calls).toEqual(['deleteShape:["mine"]', 'deleteText:["note"]']);
      expect(ME).toBe(api.selfId());
    });

    it('a refusal is reported', async () => {
      const { api } = fakeApi({ deleteShape: vi.fn(() => Promise.resolve({ ok: false as const, code: 'annotate.forbidden' as const })) });
      const ctx = gestureCtx(api, viewOf({ shapes: [shape('mine', { points: [P(0.1, 0.5), P(0.9, 0.5)] })] }));
      await startGesture('eraser', ctx, P(0.3, 0.5))?.end(P(0.3, 0.5));
      expect(ctx.failures).toEqual(['annotate.forbidden']);
    });
  });
});

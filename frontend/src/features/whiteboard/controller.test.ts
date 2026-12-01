import { describe, expect, it, vi, type Mock } from 'vitest';

import { BOARD_HEIGHT, BOARD_WIDTH, DEFAULT_BOARD_BG, NOTE_COLORS, VANISH_MS } from './constants';
import { WhiteboardController, type ControllerNotice } from './controller';
import type { ImageService } from './images';
import type { FakeCanvas} from './testing';
import { createFakeFabric, FakeObject, FakeWhiteboardApi, pointerAt, settle } from './testing';

type FakeImages = { [K in keyof ImageService]: Mock<ImageService[K]> };

function images(over: Partial<ImageService> = {}): FakeImages {
  return {
    blobToDataUrl: vi.fn(over.blobToDataUrl ?? (() => Promise.resolve(null))),
    reduceImage: vi.fn(over.reduceImage ?? (() => Promise.resolve(null))),
    importFile: vi.fn(over.importFile ?? (() => Promise.resolve({ ok: true as const, src: 'data:image/png;base64,AAAA', width: 400, height: 200 }))),
    fitDataUrl: vi.fn(over.fitDataUrl ?? ((src: string) => Promise.resolve({ ok: true as const, src, width: 400, height: 200 }))),
  };
}

function rig(options: { readOnly?: boolean; images?: ImageService | FakeImages; prepare?: (api: FakeWhiteboardApi) => void } = {}) {
  const fabric = createFakeFabric();
  const api = new FakeWhiteboardApi();
  options.prepare?.(api);
  const timers: { ms: number; fn: () => void; cleared: boolean }[] = [];
  const notices: ControllerNotice[] = [];
  const controller = new WhiteboardController({
    canvasElement: document.createElement('canvas'),
    fabric,
    api,
    images: options.images ?? images(),
    notify: (n) => notices.push(n),
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    timers: {
      setTimeout: (fn, ms) => {
        const t = { ms, fn, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    },
  });
  const canvas = fabric.canvases[0] as unknown as FakeCanvas;
  return { fabric, api, canvas, controller, timers, notices };
}

describe('canvas setup', () => {
  it('creates the canvas at the logical board size with the default board colour, and accepts a background only if it is #rrggbb', () => {
    const t = rig();
    expect(t.canvas.options).toMatchObject({ width: BOARD_WIDTH, height: BOARD_HEIGHT });
    expect(t.canvas.backgroundColor).toBe(DEFAULT_BOARD_BG);
    t.controller.setBackground('#1C2026');
    expect(t.canvas.backgroundColor).toBe('#1C2026');
    t.controller.setBackground('red; background:url(x)');
    expect(t.canvas.backgroundColor).toBe(DEFAULT_BOARD_BG);
    t.controller.setBackground(null);
    expect(t.canvas.backgroundColor).toBe(DEFAULT_BOARD_BG);
  });

  it('fits the board into its space by zoom (aspect kept, centred by the container) and reports the scale', () => {
    const t = rig();
    expect(t.controller.fit(BOARD_WIDTH / 2, 4000)).toBe(0.5);
    expect(t.canvas.dimensions).toEqual({ width: BOARD_WIDTH / 2, height: BOARD_HEIGHT / 2 });
    expect(t.canvas.zoom).toBe(0.5);
    expect(t.controller.getState().scale).toBe(0.5);
    expect(t.controller.fit(0, 100)).toBe(0.5);
  });
});

describe('tools and style', () => {
  it('switching the tool activates it (drawing mode for the pencil) and the previous one lets go', () => {
    const t = rig();
    expect(t.controller.setTool('pencil')).toBe(true);
    expect(t.canvas.isDrawingMode).toBe(true);
    t.controller.setTool('rect');
    expect(t.canvas.isDrawingMode).toBe(false);
    expect(t.controller.getState().tool).toBe('rect');
  });

  it('only valid colours and sizes are taken', () => {
    const t = rig();
    t.controller.setStyle({ stroke: 'url(javascript:alert(1))', fill: 'nope', size: 2 });
    expect(t.controller.getState().style).toMatchObject({ stroke: '#121417', fill: null, size: 2 });
    t.controller.setStyle({ stroke: '#389882', fill: '#C86D51' });
    expect(t.controller.getState().style).toMatchObject({ stroke: '#389882', fill: '#C86D51' });
  });

  it('a colour choice is applied to the selection and sent; for a text the line colour is its ink', async () => {
    const t = rig({ prepare: (api) => { api.seed('r', { type: 'rect', fill: 'transparent', stroke: '#121417' }); api.seed('t', { type: 'i-text', text: 'x', fill: '#121417' }); } });
    await settle();
    const r = t.controller.boardBridge.objectOf('r') as FakeObject;
    const x = t.controller.boardBridge.objectOf('t') as FakeObject;
    t.canvas.setActiveObject(new t.fabric.ActiveSelection([r, x], { canvas: t.canvas }));
    t.controller.setStyle({ stroke: '#C86D51' });
    await settle();
    const sent = Object.fromEntries(t.api.calls.upserts.map((u) => [u.id, u.object]));
    expect(sent['r']).toMatchObject({ stroke: '#C86D51' });
    expect(sent['t']).toMatchObject({ fill: '#C86D51' });
    t.controller.setStyle({ fill: '#389882' });
    await settle();
    // the fill reaches the closed shape, not the text (it has no background)
    expect(t.api.calls.upserts.filter((u) => u.id === 't')).toHaveLength(1);
    expect(t.api.calls.upserts.at(-1)?.object).toMatchObject({ fill: '#389882' });
  });

  it('a sticky-note colour does not stay as the fill of the next shape', () => {
    const t = rig();
    t.controller.setTool('note');
    t.controller.setStyle({ fill: NOTE_COLORS[1] ?? null });
    t.controller.setTool('rect');
    expect(t.controller.getState().style.fill).toBeNull();
  });
});

describe('read-only (a locked board for a guest)', () => {
  it('turns every tool off and refuses every command that would change the board', async () => {
    const t = rig({ readOnly: true, prepare: (api) => { api.seed('a', { type: 'rect' }); } });
    await settle();
    const a = t.controller.boardBridge.objectOf('a') as FakeObject;
    expect(t.controller.getState().readOnly).toBe(true);
    expect(t.controller.setTool('pencil')).toBe(false);
    expect(t.canvas.isDrawingMode).toBe(false);
    expect([a.selectable, a.evented, a.editable, t.canvas.selection]).toEqual([false, false, false, false]);
    expect(await t.controller.undo()).toBe(false);
    expect(await t.controller.redo()).toBe(false);
    expect(await t.controller.group()).toBe(false);
    expect(await t.controller.ungroup()).toBe(false);
    expect(await t.controller.clone()).toBe(false);
    expect(await t.controller.deleteSelected()).toBe(false);
    expect(await t.controller.addImageUrl('https://example.com/a.png')).toEqual({ ok: false, reason: 'locked' });
    expect(await t.controller.addImageFile(new Blob(['x'], { type: 'image/png' }))).toEqual({ ok: false, reason: 'locked' });
    expect(await t.controller.addImageData('data:image/png;base64,AAAA')).toEqual({ ok: false, reason: 'locked' });
    expect(t.api.calls.upserts).toEqual([]);
    expect(t.api.calls.removes).toEqual([]);
  });

  it('locking an editable board mid-session ends the pencil and drops the selection; unlocking brings the selection tool back', async () => {
    const t = rig({ prepare: (api) => { api.seed('a', { type: 'rect' }); } });
    await settle();
    t.controller.setTool('pencil');
    t.canvas.setActiveObject(t.controller.boardBridge.objectOf('a') as FakeObject);
    t.controller.setReadOnly(true);
    expect(t.canvas.isDrawingMode).toBe(false);
    expect(t.canvas.getActiveObject()).toBeUndefined();
    expect(t.controller.getState()).toMatchObject({ readOnly: true, tool: 'select' });
    t.controller.setReadOnly(false);
    expect((t.controller.boardBridge.objectOf('a') as FakeObject).selectable).toBe(true);
    expect(t.controller.setTool('pencil')).toBe(true);
  });
});

describe('images', () => {
  it('refuses an address on a private or local host, a non-https one and junk BEFORE loading anything', async () => {
    const t = rig();
    for (const bad of ['http://example.com/a.png', 'https://localhost/a.png', 'https://127.0.0.1/a.png', 'https://10.0.0.5/a.png', 'https://192.168.1.1/a.png', 'https://[::1]/a.png', 'https://169.254.169.254/latest', 'https://user:pw@example.com/a.png', 'https://2130706433/a.png', 'javascript:alert(1)', 'file:///etc/passwd', 'not a url', '']) {
      expect(await t.controller.addImageUrl(bad), bad).toEqual({ ok: false, reason: 'url' });
    }
    expect(t.fabric.loaded).toEqual([]);
    expect(t.api.calls.upserts).toEqual([]);
  });

  it('adds a public https image: loaded by address, fitted on the board, sent as a small object (no pixels)', async () => {
    const t = rig();
    expect(await t.controller.addImageUrl(' https://images.example.com/cat.png ')).toEqual({ ok: true });
    expect(t.fabric.loaded).toEqual(['https://images.example.com/cat.png']);
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object).toMatchObject({ type: 'image', src: 'https://images.example.com/cat.png' });
    expect(t.api.calls.upserts[0]?.object['left']).toBeGreaterThan(0);
  });

  it('an image that fails to load (the CSP, the network) is reported as such and leaves nothing behind', async () => {
    const t = rig();
    expect(await t.controller.addImageUrl('https://images.example.com/fail.png')).toEqual({ ok: false, reason: 'load_failed' });
    expect(t.canvas.getObjects()).toEqual([]);
  });

  it('an import whose dialog was closed while the image loaded adds nothing (isCurrent asked after the load)', async () => {
    const t = rig();
    let current = true;
    const pending = t.controller.addImageUrl('https://images.example.com/late.png', () => current);
    current = false; // the dialog is closed before the load comes back
    expect(await pending).toEqual({ ok: false, reason: 'load_failed' });
    expect(t.api.calls.upserts).toEqual([]);
    expect(t.canvas.getObjects()).toEqual([]);
    const file = t.controller.addImageFile(new Blob(['x'], { type: 'image/png' }), () => false);
    const page = t.controller.addImageData('data:image/png;base64,AAAA', () => false);
    expect(await file).toEqual({ ok: false, reason: 'load_failed' });
    expect(await page).toEqual({ ok: false, reason: 'load_failed' });
    expect(t.api.calls.upserts).toEqual([]);
    // current (the default and an explicit true) still adds
    expect(await t.controller.addImageUrl('https://images.example.com/now.png', () => true)).toEqual({ ok: true });
    expect(t.api.calls.upserts).toHaveLength(1);
  });

  it('a data: image goes through the same fitting as a file; a file is imported through the image service, which decides its type and size', async () => {
    const svc = images();
    const t = rig({ images: svc });
    expect(await t.controller.addImageUrl('data:image/png;base64,AAAA')).toEqual({ ok: true });
    expect(svc.fitDataUrl).toHaveBeenCalledWith('data:image/png;base64,AAAA');
    const f = new Blob(['x'], { type: 'image/png' });
    expect(await t.controller.addImageFile(f)).toEqual({ ok: true });
    expect(svc.importFile).toHaveBeenCalledWith(f);
    const refusing = rig({ images: images({ importFile: () => Promise.resolve({ ok: false as const, reason: 'size' as const }) }) });
    expect(await refusing.controller.addImageFile(new Blob(['x']))).toEqual({ ok: false, reason: 'size' });
    const svg = rig({ images: images({ fitDataUrl: () => Promise.resolve({ ok: false as const, reason: 'type' as const }) }) });
    expect(await svg.controller.addImageUrl('data:image/svg+xml;base64,AAAA')).toEqual({ ok: false, reason: 'type' });
  });
});

describe('export, pointer, label, selection', () => {
  it('saves the board as a PNG blob, or null when the canvas cannot be read', async () => {
    const t = rig();
    const blob = await t.controller.exportPng();
    expect(blob?.type).toBe('image/png');
    t.canvas.toCanvasElement = () => { throw new Error('tainted'); };
    expect(await t.controller.exportPng()).toBeNull();
  });

  it('sends the local pointer in board coordinates and hides it when the pointer leaves', () => {
    const t = rig();
    t.canvas.fire('mouse:move', pointerAt(12, 34));
    t.controller.pointerLeft();
    expect(t.api.calls.pointers).toEqual([{ x: 12, y: 34, active: true }, { x: 0, y: 0, active: false }]);
  });

  it('labels an object with its author while the pointer is over it, and not the ones that have no author', async () => {
    const t = rig({ prepare: (api) => { api.seed('a', { type: 'rect', left: 40, top: 50, width: 10, height: 10 }, { authorName: 'Bea' }); api.seed('b', { type: 'rect' }, { authorName: '' }); } });
    await settle();
    const a = t.controller.boardBridge.objectOf('a') as FakeObject;
    t.canvas.fire('mouse:over', { target: a });
    expect(t.controller.getState().hover).toEqual({ text: 'Bea', left: 40, top: 50 });
    t.canvas.fire('mouse:out', {});
    expect(t.controller.getState().hover).toBeNull();
    t.canvas.fire('mouse:over', { target: t.controller.boardBridge.objectOf('b') });
    expect(t.controller.getState().hover).toBeNull();
    t.canvas.fire('mouse:over', { target: new FakeObject('rect') });
    expect(t.controller.getState().hover).toBeNull();
  });

  it('keeps a snapshot of what the toolbar shows: selection kind, undo and redo', async () => {
    const t = rig({ prepare: (api) => { api.seed('a', { type: 'rect' }); api.seed('g', { type: 'group', objects: [{ type: 'rect' }] }); } });
    await settle();
    const seen = vi.fn();
    const off = t.controller.subscribe(seen);
    expect(t.controller.getState().selection).toBe('none');
    t.canvas.setActiveObject(t.controller.boardBridge.objectOf('a') as FakeObject);
    expect(t.controller.getState().selection).toBe('one');
    t.canvas.setActiveObject(t.controller.boardBridge.objectOf('g') as FakeObject);
    expect(t.controller.getState().selection).toBe('group');
    t.canvas.setActiveObject(new t.fabric.ActiveSelection([], { canvas: t.canvas }));
    expect(t.controller.getState().selection).toBe('many');
    t.canvas.discardActiveObject();
    expect(t.controller.getState().selection).toBe('none');
    await t.controller.addImageUrl('https://images.example.com/x.png');
    expect(t.controller.getState().canUndo).toBe(true);
    await t.controller.undo();
    expect(t.controller.getState()).toMatchObject({ canUndo: false, canRedo: true });
    expect(seen).toHaveBeenCalled();
    off();
    const calls = seen.mock.calls.length;
    await t.controller.redo();
    expect(seen.mock.calls.length).toBe(calls);
  });

  it('Escape leaves the tool, the selection and a text edit', () => {
    const t = rig();
    t.controller.setTool('rect');
    const text = new FakeObject('i-text', { isEditing: true });
    t.canvas.setActiveObject(text);
    t.controller.escape();
    expect(text.isEditing).toBe(false);
    expect(t.canvas.getActiveObject()).toBeUndefined();
    expect(t.controller.getState().tool).toBe('select');
  });
});

describe('teardown', () => {
  it('dispose releases the canvas, every listener, the subscription to the model and the pending vanishing-stroke timers', async () => {
    const t = rig({ prepare: (api) => { api.seed('a', { type: 'rect' }); } });
    await settle();
    t.controller.setTool('vanishing');
    const path = new FakeObject('path');
    t.canvas.add(path);
    t.canvas.fire('path:created', { path });
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]?.ms).toBe(VANISH_MS);
    expect(t.api.listenerCount).toBe(1);

    const seen = vi.fn();
    t.controller.subscribe(seen);
    t.controller.dispose();
    expect(t.canvas.disposed).toBe(true);
    expect(t.canvas.listenerCount()).toBe(0);
    expect(t.api.listenerCount).toBe(0);
    expect(t.timers[0]?.cleared).toBe(true);
    expect(t.api.calls.pointers.at(-1)).toEqual({ x: 0, y: 0, active: false });
    // nothing runs after it
    t.timers[0]?.fn();
    expect(t.canvas.getObjects()).toContain(path);
    t.api.remoteUpsert('later', { type: 'rect' });
    await settle();
    expect(t.canvas.getObjects().some((o) => t.controller.boardBridge.idOf(o) === 'later')).toBe(false);
    expect(t.controller.setTool('pencil')).toBe(false);
    expect(await t.controller.undo()).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    t.controller.dispose();
    expect(t.api.calls.pointers.filter((p) => !p.active)).toHaveLength(1);
  });

  it('a notice that arrives after dispose is not delivered', async () => {
    const t = rig();
    const slow = t.controller.addImageUrl('https://images.example.com/a.png');
    t.api.results = [{ ok: false, code: 'wb.locked' }];
    t.controller.dispose();
    await slow;
    await settle();
    expect(t.notices).toEqual([]);
  });
});

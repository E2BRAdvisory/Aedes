import { describe, expect, it, vi } from 'vitest';

import { WbTextMaxLen } from '../../core/signaling/protocol.gen';
import { WhiteboardBridge, type BridgeNotice } from './bridge';
import { PersonalHistory } from './history';
import type { FakeCanvas} from './testing';
import { createFakeFabric, FakeObject, FakeWhiteboardApi, settle } from './testing';

function rig(prepare?: (api: FakeWhiteboardApi) => void) {
  const fabric = createFakeFabric();
  const api = new FakeWhiteboardApi();
  prepare?.(api);
  const canvas = new fabric.Canvas(document.createElement('canvas')) as unknown as FakeCanvas;
  const history = new PersonalHistory();
  const notices: BridgeNotice[] = [];
  const bridge = new WhiteboardBridge({ canvas, fabric, api, history, notify: (n) => notices.push(n) });
  bridge.start();
  return { fabric, api, canvas, history, notices, bridge };
}

const rect = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'rect', left: 10, top: 10, width: 50, height: 40, fill: 'transparent', stroke: '#121417', ...over });
const idsOnCanvas = (t: ReturnType<typeof rig>): (string | undefined)[] => t.canvas.getObjects().map((o) => t.bridge.idOf(o));

describe('incoming: the canvas shows what the model holds', () => {
  it('builds the objects the model already has, in its paint order', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect({ left: 99 }));
      api.seed('c', rect({ left: 5 }));
    });
    await settle();
    expect(idsOnCanvas(t)).toEqual(['a', 'b', 'c']);
    expect(t.canvas.getObjects().map((o) => o['left'])).toEqual([10, 99, 5]);
  });

  it('keeps an object in its place when a remote edit replaces it, and does not rebuild one whose body did not change', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    const enliven = vi.spyOn(t.fabric.util, 'enlivenObjects');
    t.api.remoteUpsert('a', rect({ left: 77 }));
    await settle();
    expect(idsOnCanvas(t)).toEqual(['a', 'b']);
    expect(t.bridge.objectOf('a')?.['left']).toBe(77);
    expect(enliven).toHaveBeenCalledTimes(1);
    // the same body again (an echo, a repeated snapshot entry): no new object
    const entry = t.api.entry('a');
    if (!entry) throw new Error('entry');
    t.api.emitChange({ kind: 'upsert', id: 'a', entry, local: false });
    await settle();
    expect(enliven).toHaveBeenCalledTimes(1);
  });

  it('hands Fabric a clone of the body: Fabric may mutate what it is given, the model must not change', async () => {
    const t = rig();
    const spy = vi.spyOn(t.fabric.util, 'enlivenObjects');
    t.api.remoteUpsert('a', rect());
    await settle();
    const given = spy.mock.calls[0]?.[0]?.[0];
    expect(given).toEqual(t.api.entry('a')?.body);
    expect(given).not.toBe(t.api.entry('a')?.body);
  });

  it('a group that came over the wire (nested names in lower case) is built with the canonical names', async () => {
    const t = rig();
    const spy = vi.spyOn(t.fabric.util, 'enlivenObjects');
    t.api.remoteUpsert('g', { type: 'group', layoutManager: { type: 'layoutmanager' }, objects: [rect()] });
    await settle();
    expect((spy.mock.calls[0]?.[0]?.[0] as { layoutManager: { type: string } }).layoutManager.type).toBe('layoutManager');
    expect(t.bridge.objectOf('g')?.type).toBe('group');
  });

  it('removes what the hub removed; an opaque entry (body null) is never drawn', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('sealed', null);
    });
    await settle();
    expect(idsOnCanvas(t)).toEqual(['a']);
    t.api.remoteRemove('a');
    expect(idsOnCanvas(t)).toEqual([]);
  });

  it('a snapshot removes, adds and reorders', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    t.api.seed('c', rect({ left: 3 }));
    t.api.emitChange({ kind: 'snapshot', upserted: ['c'], removed: ['a'], reordered: false });
    await settle();
    // the hub says a is gone: the model (the fake) still lists it, so tell the model too
    t.api.remoteRemove('a');
    expect(idsOnCanvas(t)).toEqual(['b', 'c']);
  });

  it('follows the paint order of the model when it changes the relative order of objects that stay', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
      api.seed('c', rect());
    });
    await settle();
    // model order becomes c, a, b
    t.api.remoteRemove('c');
    t.api.seed('c', rect());
    t.api.emitChange({ kind: 'upsert', id: 'c', entry: t.api.entry('c') as never, local: false });
    await settle();
    expect(idsOnCanvas(t)).toEqual(['a', 'b', 'c']);
  });

  it('clear and reset empty the canvas and the personal history', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    t.history.push([{ kind: 'create', id: 'a', body: rect() }]);
    t.api.emitChange({ kind: 'clear' });
    expect(t.canvas.getObjects()).toEqual([]);
    expect(t.history.canUndo).toBe(false);
    t.api.seed('b', rect(), {}, 'upsert');
    await settle();
    expect(idsOnCanvas(t)).toEqual(['b']);
    t.history.push([{ kind: 'create', id: 'b', body: rect() }]);
    t.api.emitChange({ kind: 'reset' });
    expect(t.canvas.getObjects()).toEqual([]);
    expect(t.history.canUndo).toBe(false);
  });

  it('an object that Fabric cannot build stays out of the canvas and is reported; the rest still shows', async () => {
    const t = rig();
    t.api.remoteUpsert('bad', { type: 'rect', __fail: true });
    t.api.remoteUpsert('good', rect());
    t.api.remoteUpsert('alien', { type: 'foreign-thing' });
    await settle();
    expect(idsOnCanvas(t)).toEqual(['good']);
    expect(t.notices.flatMap((n) => (n.kind === 'unreadable' ? [n.id] : []))).toEqual(['bad', 'alien']);
  });

  it('out-of-order enlivening: only the latest edit of an id reaches the canvas', async () => {
    const t = rig();
    const resolvers: (() => void)[] = [];
    const real = t.fabric.util.enlivenObjects.bind(t.fabric.util);
    vi.spyOn(t.fabric.util, 'enlivenObjects').mockImplementation((objects) => new Promise((resolve, reject) => {
      resolvers.push(() => { real(objects).then(resolve, reject); });
    }));
    t.api.remoteUpsert('a', rect({ left: 1 }));
    t.api.remoteUpsert('a', rect({ left: 2 }));
    expect(resolvers).toHaveLength(2);
    // the newer finishes first, the older after: the older must not overwrite it
    resolvers[1]?.();
    await settle();
    resolvers[0]?.();
    await settle();
    expect(t.bridge.objectOf('a')?.['left']).toBe(2);
    expect(t.canvas.getObjects()).toHaveLength(1);
  });

  it('an object removed while it was being built is not added', async () => {
    const t = rig();
    const resolvers: (() => void)[] = [];
    const real = t.fabric.util.enlivenObjects.bind(t.fabric.util);
    vi.spyOn(t.fabric.util, 'enlivenObjects').mockImplementation((objects) => new Promise((resolve, reject) => {
      resolvers.push(() => { real(objects).then(resolve, reject); });
    }));
    t.api.remoteUpsert('a', rect());
    t.api.remoteRemove('a');
    resolvers[0]?.();
    await settle();
    expect(t.canvas.getObjects()).toEqual([]);
  });

  it('a change that arrives after dispose is ignored', async () => {
    const t = rig();
    t.bridge.dispose();
    t.api.remoteUpsert('a', rect());
    await settle();
    expect(t.canvas.getObjects()).toEqual([]);
  });
});

describe('outgoing: new objects', () => {
  it('gives an object an id, shows it, sends it through the model and records it for undo', async () => {
    const t = rig();
    const obj = new FakeObject('rect', rect());
    const r = await t.bridge.addNew(obj);
    expect(r.ok).toBe(true);
    expect(t.canvas.getObjects()).toContain(obj);
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.id).toBe(t.bridge.idOf(obj));
    expect(t.history.canUndo).toBe(true);
  });

  it('a refused object disappears again and the refusal is reported (the model is the authority)', async () => {
    const t = rig();
    t.api.results = [{ ok: false, code: 'wb.locked' }];
    const obj = new FakeObject('rect', rect());
    const r = await t.bridge.addNew(obj);
    await settle();
    expect(r.ok).toBe(false);
    expect(t.canvas.getObjects()).toEqual([]);
    expect(t.notices).toContainEqual({ kind: 'rejected', code: 'wb.locked', retryAfterMs: undefined });
    expect(t.history.canUndo).toBe(false);
  });

  it('a refused edit of an existing object goes back to what the model holds', async () => {
    const t = rig((api) => {
      api.seed('a', rect({ left: 10 }));
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    obj.set({ left: 500 });
    t.api.results = [{ ok: false, code: 'wb.too_large' }];
    await t.bridge.restyle([obj], () => ({ stroke: '#C86D51' }));
    await settle();
    expect(t.bridge.objectOf('a')?.['left']).toBe(10);
    expect(t.notices.some((n) => n.kind === 'rejected' && n.code === 'wb.too_large')).toBe(true);
  });
});

describe('outgoing: gestures on existing objects', () => {
  it('a drag holds the object, sends ONE upsert at the end, and a remote change meanwhile does not touch the canvas', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    t.canvas.fire('object:moving', { target: obj });
    t.canvas.fire('object:moving', { target: obj });
    expect(t.api.calls.begun).toEqual(['a']);
    t.api.remoteUpsert('a', rect({ left: 999 }));
    await settle();
    expect(t.bridge.objectOf('a')).toBe(obj);
    obj.set({ left: 42 });
    t.canvas.fire('object:modified', { target: obj });
    await settle();
    expect(t.api.calls.ended).toEqual([{ id: 'a', commit: true }]);
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object['left']).toBe(42);
    expect(t.history.canUndo).toBe(true);
  });

  it('an enlivening already in flight when the drag begins does not replace the object under the pointer', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    const resolvers: (() => void)[] = [];
    const real = t.fabric.util.enlivenObjects.bind(t.fabric.util);
    vi.spyOn(t.fabric.util, 'enlivenObjects').mockImplementation((objects) => new Promise((resolve, reject) => {
      resolvers.push(() => { real(objects).then(resolve, reject); });
    }));
    t.api.remoteUpsert('a', rect({ left: 555 }));
    t.canvas.fire('object:moving', { target: obj });
    resolvers[0]?.();
    await settle();
    expect(t.bridge.objectOf('a')).toBe(obj);
    expect(t.canvas.getObjects()).toEqual([obj]);
  });

  it('a pointer release without a modification abandons the hold', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    t.canvas.fire('object:moving', { target: obj });
    t.canvas.fire('mouse:up', { e: {}, scenePoint: { x: 0, y: 0 } });
    expect(t.api.calls.ended).toEqual([{ id: 'a', commit: false }]);
    expect(t.api.calls.upserts).toHaveLength(0);
  });

  it('a modified active selection is read in board coordinates (dissolved first) and put back together', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    const a = t.bridge.objectOf('a') as FakeObject;
    const b = t.bridge.objectOf('b') as FakeObject;
    const selection = new t.fabric.ActiveSelection([a, b], { canvas: t.canvas });
    t.canvas.setActiveObject(selection);
    const discard = vi.spyOn(t.canvas, 'discardActiveObject');
    t.canvas.fire('object:moving', { target: selection });
    t.canvas.fire('object:modified', { target: selection });
    await settle();
    expect(discard).toHaveBeenCalled();
    expect(t.api.calls.upserts.map((u) => u.id).sort()).toEqual(['a', 'b']);
    expect(t.canvas.getActiveObject()?.type).toBe('activeSelection');
    expect(t.api.calls.ended.map((e) => e.id).sort()).toEqual(['a', 'b']);
  });

  it('colour pickers send the objects they changed', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    await t.bridge.restyle([obj, new FakeObject('rect')], () => ({ stroke: '#389882' }));
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object['stroke']).toBe('#389882');
  });
});

describe('text editing', () => {
  it('a new text is sent once, when editing ends (the object:modified that follows is not a second upsert)', async () => {
    const t = rig();
    const text = new FakeObject('i-text', { text: 'hello' });
    t.canvas.add(text);
    t.canvas.fire('text:editing:exited', { target: text });
    t.canvas.fire('object:modified', { target: text });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object['text']).toBe('hello');
  });

  it('an emptied new text leaves no trace; an emptied existing text is removed from the board', async () => {
    const t = rig((api) => {
      api.seed('t', { type: 'i-text', text: 'x' });
    });
    await settle();
    const fresh = new FakeObject('i-text', { text: '   ' });
    t.canvas.add(fresh);
    t.canvas.fire('text:editing:exited', { target: fresh });
    await settle();
    expect(t.canvas.getObjects()).not.toContain(fresh);
    expect(t.api.calls.upserts).toHaveLength(0);
    const old = t.bridge.objectOf('t') as FakeObject;
    old.set({ text: '' });
    t.canvas.fire('text:editing:exited', { target: old });
    await settle();
    expect(t.api.calls.removes).toEqual(['t']);
  });

  it('an existing text that changed is sent by its object:modified; one that did not releases the hold', async () => {
    const t = rig((api) => {
      api.seed('t', { type: 'i-text', text: 'one' });
    });
    await settle();
    const obj = t.bridge.objectOf('t') as FakeObject;
    t.canvas.fire('text:editing:entered', { target: obj });
    expect(t.api.calls.begun).toEqual(['t']);
    obj.set({ text: 'two' });
    t.canvas.fire('text:editing:exited', { target: obj });
    t.canvas.fire('object:modified', { target: obj });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.ended).toEqual([{ id: 't', commit: true }]);

    t.canvas.fire('text:editing:entered', { target: obj });
    t.canvas.fire('text:editing:exited', { target: obj });
    await settle();
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.ended.at(-1)).toEqual({ id: 't', commit: false });
  });

  it('a text longer than the hub accepts is cut to its limit (in code points) instead of being refused', async () => {
    const t = rig();
    const text = new FakeObject('i-text', { text: '\u{1F600}'.repeat(WbTextMaxLen + 5) });
    t.canvas.add(text);
    t.canvas.fire('text:editing:exited', { target: text });
    await settle();
    expect(Array.from(String(t.api.calls.upserts[0]?.object['text']))).toHaveLength(WbTextMaxLen);
  });
});

describe('delete, group, ungroup, clone', () => {
  it('deleting takes the object off the canvas at once and removes it on the hub; a refusal brings it back', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    const a = t.bridge.objectOf('a') as FakeObject;
    await t.bridge.removeObjects([a]);
    expect(t.api.calls.removes).toEqual(['a']);
    expect(idsOnCanvas(t)).toEqual(['b']);
    expect(t.history.canUndo).toBe(true);

    // a refused remove: the model still has the object, the canvas realigns
    t.api.results = [{ ok: false, code: 'wb.locked' }];
    const b = t.bridge.objectOf('b') as FakeObject;
    await t.bridge.removeObjects([b]);
    await settle();
    expect(idsOnCanvas(t)).toEqual(['b']);
    expect(t.notices.some((n) => n.kind === 'rejected' && n.code === 'wb.locked')).toBe(true);
  });

  it('groups two selected objects: one upsert for the group, then a remove for each member', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    const members = ['a', 'b'].map((id) => t.bridge.objectOf(id) as FakeObject);
    t.canvas.setActiveObject(new t.fabric.ActiveSelection(members, { canvas: t.canvas }));
    expect(await t.bridge.group()).toBe(true);
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.object['type']).toBe('group');
    expect(t.api.calls.removes.sort()).toEqual(['a', 'b']);
    expect(t.canvas.getObjects().map((o) => o.type)).toEqual(['group']);
  });

  it('a refused group brings the members back from the model', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
      api.seed('b', rect());
    });
    await settle();
    const members = ['a', 'b'].map((id) => t.bridge.objectOf(id) as FakeObject);
    t.canvas.setActiveObject(new t.fabric.ActiveSelection(members, { canvas: t.canvas }));
    t.api.results = [{ ok: false, code: 'wb.too_large' }];
    expect(await t.bridge.group()).toBe(false);
    await settle();
    expect(t.canvas.getObjects().map((o) => o.type)).toEqual(['rect', 'rect']);
    expect(t.api.calls.removes).toEqual([]);
  });

  it('ungroups into new objects (one upsert each) and removes the group', async () => {
    const t = rig((api) => {
      api.seed('g', { type: 'group', objects: [rect({ left: 1 }), rect({ left: 2 })] });
    });
    await settle();
    const group = t.bridge.objectOf('g') as FakeObject;
    t.canvas.setActiveObject(group);
    expect(await t.bridge.ungroup()).toBe(true);
    expect(t.api.calls.upserts).toHaveLength(2);
    expect(t.api.calls.removes).toEqual(['g']);
    expect(t.canvas.getObjects().map((o) => o.type)).toEqual(['rect', 'rect']);
  });

  it('clones the selection a little to the side, as new objects', async () => {
    const t = rig((api) => {
      api.seed('a', rect({ left: 10, top: 20 }));
    });
    await settle();
    t.canvas.setActiveObject(t.bridge.objectOf('a') as FakeObject);
    expect(await t.bridge.clone()).toBe(true);
    expect(t.api.calls.upserts).toHaveLength(1);
    expect(t.api.calls.upserts[0]?.id).not.toBe('a');
    expect(t.api.calls.upserts[0]?.object['left']).toBeGreaterThan(10);
    expect(t.canvas.getObjects()).toHaveLength(2);
  });

  it('group, ungroup and clone with nothing suitable selected do nothing', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    expect(await t.bridge.group()).toBe(false);
    expect(await t.bridge.ungroup()).toBe(false);
    expect(await t.bridge.clone()).toBe(false);
    expect(t.api.calls.upserts).toHaveLength(0);
  });
});

describe('personal undo and redo (inverse operations)', () => {
  it('undoes a creation with a remove and redoes it with an upsert of the same id', async () => {
    const t = rig();
    const obj = new FakeObject('rect', rect());
    await t.bridge.addNew(obj);
    const id = t.bridge.idOf(obj) as string;
    expect(await t.bridge.undo()).toBe(true);
    expect(t.api.calls.removes).toEqual([id]);
    expect(t.canvas.getObjects()).toEqual([]);
    expect(await t.bridge.redo()).toBe(true);
    await settle();
    expect(t.api.calls.upserts.at(-1)?.id).toBe(id);
    expect(t.canvas.getObjects()).toHaveLength(1);
  });

  it('undoes a deletion by putting the object back under its id', async () => {
    const t = rig((api) => {
      api.seed('a', rect({ left: 33 }));
    });
    await settle();
    await t.bridge.removeObjects([t.bridge.objectOf('a') as FakeObject]);
    expect(t.canvas.getObjects()).toEqual([]);
    await t.bridge.undo();
    expect(t.api.calls.upserts.at(-1)?.id).toBe('a');
    expect(t.bridge.objectOf('a')?.['left']).toBe(33);
  });

  it('undoes a modification with the body it had before', async () => {
    const t = rig((api) => {
      api.seed('a', rect({ left: 10 }));
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    t.canvas.fire('object:moving', { target: obj });
    obj.set({ left: 200 });
    t.canvas.fire('object:modified', { target: obj });
    await settle();
    await t.bridge.undo();
    expect(t.api.calls.upserts.at(-1)?.object['left']).toBe(10);
    expect(t.bridge.objectOf('a')?.['left']).toBe(10);
    await t.bridge.redo();
    expect(t.api.calls.upserts.at(-1)?.object['left']).toBe(200);
  });

  it('does not undo what other participants did: their objects are not in the stack', async () => {
    const t = rig();
    t.api.remoteUpsert('theirs', rect());
    await settle();
    expect(t.history.canUndo).toBe(false);
    expect(await t.bridge.undo()).toBe(false);
  });

  it('a new gesture discards what could have been redone', async () => {
    const t = rig();
    await t.bridge.addNew(new FakeObject('rect', rect()));
    await t.bridge.undo();
    expect(t.history.canRedo).toBe(true);
    await t.bridge.addNew(new FakeObject('rect', rect()));
    expect(t.history.canRedo).toBe(false);
  });
});

describe('interaction modes and lifecycle', () => {
  it('objects react as the mode says: edit selects, erase hit-tests only, draw and locked are inert', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    const obj = t.bridge.objectOf('a') as FakeObject;
    t.bridge.setInteraction('erase');
    expect([obj.selectable, obj.evented, t.canvas.selection]).toEqual([false, true, false]);
    t.bridge.setInteraction('draw');
    expect([obj.selectable, obj.evented]).toEqual([false, false]);
    t.bridge.setInteraction('locked');
    expect([obj.selectable, obj.evented, obj.editable]).toEqual([false, false, false]);
    t.bridge.setInteraction('edit');
    expect([obj.selectable, obj.evented, t.canvas.selection]).toEqual([true, true, true]);
    // an object built later takes the current mode
    t.bridge.setInteraction('locked');
    t.api.remoteUpsert('b', rect());
    await settle();
    expect(t.bridge.objectOf('b')?.selectable).toBe(false);
  });

  it('locking ends a text edit in progress and drops the selection', () => {
    const t = rig();
    const text = new FakeObject('i-text', { text: 'x', isEditing: true });
    t.canvas.add(text);
    t.canvas.setActiveObject(text);
    t.bridge.setInteraction('locked');
    expect(text.isEditing).toBe(false);
    expect(t.canvas.getActiveObject()).toBeUndefined();
  });

  it('dispose releases the listeners and abandons gestures in progress', async () => {
    const t = rig((api) => {
      api.seed('a', rect());
    });
    await settle();
    t.canvas.fire('object:moving', { target: t.bridge.objectOf('a') as FakeObject });
    expect(t.api.listenerCount).toBe(1);
    t.bridge.dispose();
    expect(t.api.listenerCount).toBe(0);
    expect(t.canvas.listenerCount()).toBe(0);
    expect(t.api.calls.ended).toEqual([{ id: 'a', commit: false }]);
    t.bridge.dispose();
    expect(t.api.calls.ended).toHaveLength(1);
  });
});

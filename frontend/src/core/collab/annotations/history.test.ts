import { describe, expect, it } from 'vitest';

import { HISTORY_ACTS_MAX, HISTORY_ITEMS_MAX, History, redoSteps, undoSteps, type Act } from './history';
import { ALICE, BOB, OWNER, shapeBody, textBody } from './testing';

const created = (id: string, owner = OWNER): Act => ({ kind: 'shape.create', owner, id, shape: shapeBody() });

describe('History: stacks of the acts of the user, one pair per screen', () => {
  it('push makes an act undoable; takeUndo/undone moves it to the redo side; takeRedo/redone brings it back', () => {
    const h = new History();
    h.push(created('a'));
    h.push(created('b'));
    expect(h.canUndo(OWNER)).toBe(true);
    expect(h.canRedo(OWNER)).toBe(false);
    const b = h.takeUndo(OWNER);
    expect(b).toMatchObject({ id: 'b' });
    if (b) h.undone(b);
    expect(h.canRedo(OWNER)).toBe(true);
    const again = h.takeRedo(OWNER);
    if (again) h.redone(again);
    expect(h.takeUndo(OWNER)).toMatchObject({ id: 'b' });
    expect(h.takeUndo(OWNER)).toMatchObject({ id: 'a' });
    expect(h.takeUndo(OWNER)).toBeUndefined();
  });

  it('a new act empties the redo stack', () => {
    const h = new History();
    h.push(created('a'));
    const a = h.takeUndo(OWNER);
    if (a) h.undone(a);
    expect(h.canRedo(OWNER)).toBe(true);
    h.push(created('b'));
    expect(h.canRedo(OWNER)).toBe(false);
  });

  it('screens are independent, and forget drops one', () => {
    const h = new History();
    h.push(created('a', OWNER));
    h.push(created('b', BOB));
    expect(h.canUndo(OWNER) && h.canUndo(BOB)).toBe(true);
    h.forget(OWNER);
    expect(h.canUndo(OWNER)).toBe(false);
    expect(h.canUndo(BOB)).toBe(true);
    h.clear();
    expect(h.size).toBe(0);
  });

  it('is limited: the oldest acts go past the count and past the item budget', () => {
    const h = new History();
    for (let i = 0; i < HISTORY_ACTS_MAX + 20; i++) h.push(created(`s${String(i)}`));
    let n = 0;
    let last: Act | undefined;
    for (let a = h.takeUndo(OWNER); a !== undefined; a = h.takeUndo(OWNER)) {
      n++;
      last = a;
    }
    expect(n).toBe(HISTORY_ACTS_MAX);
    expect(last).toMatchObject({ id: 's20' }); // the oldest kept one

    const heavy = new History();
    const items = Array.from({ length: 600 }, (_, i) => ({ id: `i${String(i)}`, drawer: OWNER, shape: shapeBody() }));
    heavy.push({ kind: 'clear', owner: OWNER, shapes: items, texts: [] });
    heavy.push({ kind: 'clear', owner: OWNER, shapes: items, texts: [] });
    expect(600 * 2).toBeGreaterThan(HISTORY_ITEMS_MAX);
    expect(heavy.takeUndo(OWNER)).toBeDefined();
    expect(heavy.takeUndo(OWNER)).toBeUndefined(); // the older clear was dropped
    // one act is always kept, however heavy
    const single = new History();
    single.push({ kind: 'clear', owner: OWNER, shapes: Array.from({ length: HISTORY_ITEMS_MAX + 5 }, (_, i) => ({ id: `x${String(i)}`, drawer: OWNER, shape: shapeBody() })), texts: [] });
    expect(single.canUndo(OWNER)).toBe(true);
  });

  it('subscribers hear every change of the stacks and state() is a primitive for the toolbar (1 undo, 2 redo)', () => {
    const h = new History();
    let n = 0;
    const off = h.subscribe(() => {
      n++;
    });
    expect(h.state(OWNER)).toBe(0);
    h.push(created('a'));
    expect(h.state(OWNER)).toBe(1);
    const a = h.takeUndo(OWNER);
    if (a) h.undone(a);
    expect(h.state(OWNER)).toBe(2);
    h.push(created('b'));
    const b = h.takeUndo(OWNER);
    if (b) h.undone(b);
    expect(h.state(OWNER)).toBe(2);
    h.push(created('c'));
    expect(h.state(OWNER)).toBe(1);
    expect(n).toBeGreaterThanOrEqual(7);
    off();
    const before = n;
    h.clear();
    expect(n).toBe(before);
  });

  it('putBack returns an act that was taken and not run to the side it came from', () => {
    const h = new History();
    h.push(created('a'));
    const a = h.takeUndo(OWNER);
    expect(h.canUndo(OWNER)).toBe(false);
    if (a) h.putBack(a, 'undo');
    expect(h.canUndo(OWNER)).toBe(true);
  });
});

describe('undo and redo steps: what goes on the wire', () => {
  it('create: undo deletes, redo creates again with the same id', () => {
    const act: Act = { kind: 'shape.create', owner: OWNER, id: 'a', shape: shapeBody() };
    expect(undoSteps(act, ALICE)).toEqual([{ op: 'shape.delete', owner: OWNER, id: 'a' }]);
    expect(redoSteps(act)).toEqual([{ op: 'shape.create', owner: OWNER, id: 'a', shape: shapeBody() }]);
    const t: Act = { kind: 'text.create', owner: OWNER, id: 't', text: textBody() };
    expect(undoSteps(t, ALICE)).toEqual([{ op: 'text.delete', owner: OWNER, id: 't' }]);
    expect(redoSteps(t)).toEqual([{ op: 'text.create', owner: OWNER, id: 't', text: textBody() }]);
  });

  it('edit and move: undo sends the previous body or position, redo the new one', () => {
    const upd: Act = { kind: 'text.update', owner: OWNER, id: 't', before: textBody({ text: 'a' }), after: textBody({ text: 'b' }) };
    expect(undoSteps(upd, ALICE)).toEqual([{ op: 'text.update', owner: OWNER, id: 't', text: textBody({ text: 'a' }) }]);
    expect(redoSteps(upd)).toEqual([{ op: 'text.update', owner: OWNER, id: 't', text: textBody({ text: 'b' }) }]);
    const before = [{ x: 0, y: 0 }, { x: 1, y: 1 }];
    const mv: Act = { kind: 'shape.move', owner: OWNER, id: 's', before, after: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }] };
    expect(undoSteps(mv, ALICE)).toEqual([{ op: 'shape.move', owner: OWNER, id: 's', points: before }]);
    const tm: Act = { kind: 'text.move', owner: OWNER, id: 't', before: { x: 0.1, y: 0.1 }, after: { x: 0.5, y: 0.5 } };
    expect(redoSteps(tm)).toEqual([{ op: 'text.move', owner: OWNER, id: 't', pos: { x: 0.5, y: 0.5 } }]);
  });

  it('erase of an own annotation: undo creates it again (a drawer cannot restore), redo deletes it', () => {
    const act: Act = { kind: 'shape.erase', owner: OWNER, drawer: ALICE, id: 'a', shape: shapeBody() };
    expect(undoSteps(act, ALICE)).toEqual([{ op: 'shape.create', owner: OWNER, id: 'a', shape: shapeBody() }]);
    expect(redoSteps(act)).toEqual([{ op: 'shape.delete', owner: OWNER, id: 'a' }]);
    const t: Act = { kind: 'text.erase', owner: OWNER, drawer: ALICE, id: 't', text: textBody() };
    expect(undoSteps(t, ALICE)).toEqual([{ op: 'text.create', owner: OWNER, id: 't', text: textBody() }]);
  });

  it('erase of somebody else annotation by the owner of the screen: undo restores it on behalf of its drawer (tomb of the hub)', () => {
    const act: Act = { kind: 'shape.erase', owner: OWNER, drawer: BOB, id: 'a', shape: shapeBody() };
    expect(undoSteps(act, OWNER)).toEqual([{ op: 'shape.restore', owner: OWNER, id: 'a', shape: shapeBody(), drawer: BOB }]);
    const t: Act = { kind: 'text.erase', owner: OWNER, drawer: BOB, id: 't', text: textBody() };
    expect(undoSteps(t, OWNER)).toEqual([{ op: 'text.restore', owner: OWNER, id: 't', text: textBody(), drawer: BOB }]);
  });

  it('somebody who is neither the drawer nor the owner cannot bring an annotation back: no steps', () => {
    expect(undoSteps({ kind: 'shape.erase', owner: OWNER, drawer: BOB, id: 'a', shape: shapeBody() }, ALICE)).toBeNull();
    expect(undoSteps({ kind: 'text.erase', owner: OWNER, drawer: BOB, id: 'a', text: textBody() }, ALICE)).toBeNull();
  });

  it('clear by the owner: undo brings everything back, own items created and the others restored, in storing order; redo deletes the ids', () => {
    const act: Act = {
      kind: 'clear',
      owner: OWNER,
      shapes: [
        { id: 's1', drawer: OWNER, shape: shapeBody() },
        { id: 's2', drawer: BOB, shape: shapeBody() },
      ],
      texts: [{ id: 't1', drawer: ALICE, text: textBody() }],
    };
    expect(undoSteps(act, OWNER)?.map((s) => [s.op, s.id])).toEqual([
      ['shape.create', 's1'],
      ['shape.restore', 's2'],
      ['text.restore', 't1'],
    ]);
    expect(redoSteps(act)?.map((s) => [s.op, s.id])).toEqual([
      ['shape.delete', 's1'],
      ['shape.delete', 's2'],
      ['text.delete', 't1'],
    ]);
  });

  it('clear by a participant holds only its own shapes: undo creates them; nothing to undo at all gives null', () => {
    const own: Act = { kind: 'clear', owner: OWNER, shapes: [{ id: 's1', drawer: ALICE, shape: shapeBody() }], texts: [] };
    expect(undoSteps(own, ALICE)?.map((s) => s.op)).toEqual(['shape.create']);
    const foreign: Act = { kind: 'clear', owner: OWNER, shapes: [{ id: 's1', drawer: BOB, shape: shapeBody() }], texts: [] };
    expect(undoSteps(foreign, ALICE)).toBeNull();
    expect(undoSteps({ kind: 'clear', owner: OWNER, shapes: [], texts: [] }, OWNER)).toBeNull();
  });
});

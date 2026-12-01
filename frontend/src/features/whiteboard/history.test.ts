import { describe, expect, it, vi } from 'vitest';

import { PersonalHistory, type HistoryEntry } from './history';

const body = (n: number, pad = 0): Record<string, unknown> => ({ type: 'rect', n, pad: 'x'.repeat(pad) });
const create = (id: string, n = 1, pad = 0): HistoryEntry => [{ kind: 'create', id, body: body(n, pad) }];

describe('personal history', () => {
  it('undo moves an entry to the redo stack, redo moves it back, newest first', () => {
    const h = new PersonalHistory();
    h.push(create('a'));
    h.push(create('b'));
    expect(h.takeUndo()?.[0]).toMatchObject({ id: 'b' });
    expect(h.canRedo).toBe(true);
    expect(h.takeUndo()?.[0]).toMatchObject({ id: 'a' });
    expect(h.takeUndo()).toBeUndefined();
    expect(h.takeRedo()?.[0]).toMatchObject({ id: 'a' });
    expect(h.depth).toEqual({ undo: 1, redo: 1 });
  });

  it('a new entry drops the redo stack; an empty entry is ignored', () => {
    const h = new PersonalHistory();
    h.push(create('a'));
    h.takeUndo();
    h.push([]);
    expect(h.canRedo).toBe(true);
    h.push(create('b'));
    expect(h.canRedo).toBe(false);
  });

  it('keeps at most the configured number of entries (oldest go first)', () => {
    const h = new PersonalHistory({ entries: 3, bytes: 1 << 30 });
    for (let i = 0; i < 5; i++) h.push(create(`o${String(i)}`));
    expect(h.depth.undo).toBe(3);
    expect(h.takeUndo()?.[0]).toMatchObject({ id: 'o4' });
    h.takeUndo();
    expect(h.takeUndo()?.[0]).toMatchObject({ id: 'o2' });
  });

  it('keeps the bytes it holds under the limit, but always the newest entry, however large', () => {
    const h = new PersonalHistory({ entries: 100, bytes: 1000 });
    h.push(create('a', 1, 400));
    h.push(create('b', 1, 400));
    h.push(create('c', 1, 400));
    expect(h.depth.undo).toBeLessThan(3);
    h.push(create('huge', 1, 5000));
    expect(h.depth.undo).toBe(1);
    expect(h.takeUndo()?.[0]).toMatchObject({ id: 'huge' });
  });

  it('clear empties both stacks and notifies once; subscribers can leave', () => {
    const h = new PersonalHistory();
    const fn = vi.fn();
    const off = h.subscribe(fn);
    h.push(create('a'));
    h.clear();
    expect(h.canUndo || h.canRedo).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);
    h.clear();
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    h.push(create('b'));
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

/**
 * Undo and redo of the OWN acts of the local user on a shared screen (Ctrl+Z / Ctrl+Y, 02 section 5.11).
 *
 * The history never reaches for somebody else's drawing: it holds what this user did (created, edited, moved, erased, cleared)
 * and turns it into the wire operations that undo or redo it. It is bounded (50 acts and 1000 items per screen: the hub keeps
 * only the last 700 erased items as `tombs`, a bigger undo would be refused anyway) and one stack pair per screen, dropped with the screen.
 *
 * How an act is undone, in terms the hub accepts:
 *  - created -> deleted; erased or cleared -> created again with the same id when the user drew it, or `restore`d (on behalf of the
 *    drawer, owner of the screen only, needs the tomb of the hub) when the owner erased somebody else's annotation; edited or moved
 *    -> the previous body or position is sent again;
 *  - redo is the opposite; redoing a clear deletes the items that were cleared (the ones still there), it does not clear again.
 * `undoSteps` / `redoSteps` return the steps in the order to run them, or `null` when this user could not do it (the act is dropped).
 *
 * Pure: no clock, no network, no model. The session runs the steps against both.
 */
import type { ShapeBody, TextBody } from '../../signaling/protocol.gen';
import type { Pt } from './coords';

export const HISTORY_ACTS_MAX = 50;
export const HISTORY_ITEMS_MAX = 1000;

export interface ErasedShape {
  readonly id: string;
  readonly drawer: string;
  readonly shape: ShapeBody;
}
export interface ErasedText {
  readonly id: string;
  readonly drawer: string;
  readonly text: TextBody;
}

export type Act =
  | { readonly kind: 'shape.create'; readonly owner: string; readonly id: string; readonly shape: ShapeBody }
  | { readonly kind: 'text.create'; readonly owner: string; readonly id: string; readonly text: TextBody }
  | { readonly kind: 'text.update'; readonly owner: string; readonly id: string; readonly before: TextBody; readonly after: TextBody }
  | { readonly kind: 'shape.move'; readonly owner: string; readonly id: string; readonly before: readonly Pt[]; readonly after: readonly Pt[] }
  | { readonly kind: 'text.move'; readonly owner: string; readonly id: string; readonly before: Pt; readonly after: Pt }
  | { readonly kind: 'shape.erase'; readonly owner: string; readonly drawer: string; readonly id: string; readonly shape: ShapeBody }
  | { readonly kind: 'text.erase'; readonly owner: string; readonly drawer: string; readonly id: string; readonly text: TextBody }
  /** The shapes (`clear.shapes`) and/or texts (`clear.texts`) that one clear removed, in storing order. */
  | { readonly kind: 'clear'; readonly owner: string; readonly shapes: readonly ErasedShape[]; readonly texts: readonly ErasedText[] };

export type Step =
  | { readonly op: 'shape.create'; readonly owner: string; readonly id: string; readonly shape: ShapeBody }
  | { readonly op: 'shape.restore'; readonly owner: string; readonly id: string; readonly shape: ShapeBody; readonly drawer: string }
  | { readonly op: 'shape.delete'; readonly owner: string; readonly id: string }
  | { readonly op: 'shape.move'; readonly owner: string; readonly id: string; readonly points: readonly Pt[] }
  | { readonly op: 'text.create'; readonly owner: string; readonly id: string; readonly text: TextBody }
  | { readonly op: 'text.restore'; readonly owner: string; readonly id: string; readonly text: TextBody; readonly drawer: string }
  | { readonly op: 'text.delete'; readonly owner: string; readonly id: string }
  | { readonly op: 'text.update'; readonly owner: string; readonly id: string; readonly text: TextBody }
  | { readonly op: 'text.move'; readonly owner: string; readonly id: string; readonly pos: Pt };

const weight = (a: Act): number => (a.kind === 'clear' ? Math.max(1, a.shapes.length + a.texts.length) : 1);

interface Stacks {
  undo: Act[];
  redo: Act[];
}

export class History {
  private readonly screens = new Map<string, Stacks>();
  private readonly listeners = new Set<() => void>();

  /** Called after every change of the stacks (the toolbar enables Undo and Redo from them). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 0 = nothing, 1 = can undo, 2 = can redo, 3 = both: a primitive for `useSyncExternalStore`. */
  state(owner: string): number {
    return (this.canUndo(owner) ? 1 : 0) | (this.canRedo(owner) ? 2 : 0);
  }

  private changed(): void {
    for (const l of [...this.listeners]) l();
  }

  constructor(
    private readonly maxActs = HISTORY_ACTS_MAX,
    private readonly maxItems = HISTORY_ITEMS_MAX,
  ) {}

  private stacks(owner: string): Stacks {
    let s = this.screens.get(owner);
    if (s === undefined) {
      s = { undo: [], redo: [] };
      this.screens.set(owner, s);
    }
    return s;
  }

  /** A new act of the user: it can be undone, and what could have been redone is gone. */
  push(act: Act): void {
    const s = this.stacks(act.owner);
    s.redo = [];
    s.undo.push(act);
    this.trim(s.undo);
    this.changed();
  }

  canUndo(owner: string): boolean {
    return (this.screens.get(owner)?.undo.length ?? 0) > 0;
  }

  canRedo(owner: string): boolean {
    return (this.screens.get(owner)?.redo.length ?? 0) > 0;
  }

  /** Takes the last act to undo. The caller hands it back with `done` (it went through) or drops it (it could not be undone). */
  takeUndo(owner: string): Act | undefined {
    const act = this.screens.get(owner)?.undo.pop();
    if (act !== undefined) this.changed();
    return act;
  }

  takeRedo(owner: string): Act | undefined {
    const act = this.screens.get(owner)?.redo.pop();
    if (act !== undefined) this.changed();
    return act;
  }

  /** The act was undone: it can be redone. */
  undone(act: Act): void {
    const s = this.stacks(act.owner);
    s.redo.push(act);
    this.trim(s.redo);
    this.changed();
  }

  /** The act was redone: it can be undone again (and the rest of the redo stack stays). */
  redone(act: Act): void {
    const s = this.stacks(act.owner);
    s.undo.push(act);
    this.trim(s.undo);
    this.changed();
  }

  /** A take that did not run (nothing was sent): the act goes back where it came from. */
  putBack(act: Act, from: 'undo' | 'redo'): void {
    const s = this.stacks(act.owner);
    (from === 'undo' ? s.undo : s.redo).push(act);
    this.changed();
  }

  /** The screen is gone (the owner stopped sharing, left, or the room changed). */
  forget(owner: string): void {
    if (this.screens.delete(owner)) this.changed();
  }

  clear(): void {
    this.screens.clear();
    this.changed();
  }

  get size(): number {
    let n = 0;
    for (const s of this.screens.values()) n += s.undo.length + s.redo.length;
    return n;
  }

  /** Keeps the newest acts within both bounds (the count of acts and the count of items they hold). */
  private trim(stack: Act[]): void {
    let items = stack.reduce((n, a) => n + weight(a), 0);
    while (stack.length > 1 && (stack.length > this.maxActs || items > this.maxItems)) {
      const dropped = stack.shift();
      if (dropped !== undefined) items -= weight(dropped);
    }
  }
}

// ---- inverse and replay of an act ----------------------------------------------------------------------------------------

/** The steps that undo `act` for the user `self`, or `null` when this user could not do them. */
export function undoSteps(act: Act, self: string): Step[] | null {
  switch (act.kind) {
    case 'shape.create':
      return [{ op: 'shape.delete', owner: act.owner, id: act.id }];
    case 'text.create':
      return [{ op: 'text.delete', owner: act.owner, id: act.id }];
    case 'text.update':
      return [{ op: 'text.update', owner: act.owner, id: act.id, text: act.before }];
    case 'shape.move':
      return [{ op: 'shape.move', owner: act.owner, id: act.id, points: act.before }];
    case 'text.move':
      return [{ op: 'text.move', owner: act.owner, id: act.id, pos: act.before }];
    case 'shape.erase': {
      const step = reinstateShape(act.owner, act, self);
      return step === null ? null : [step];
    }
    case 'text.erase': {
      const step = reinstateText(act.owner, act, self);
      return step === null ? null : [step];
    }
    case 'clear': {
      const steps: Step[] = [];
      for (const s of act.shapes) {
        const step = reinstateShape(act.owner, s, self);
        if (step !== null) steps.push(step);
      }
      for (const t of act.texts) {
        const step = reinstateText(act.owner, t, self);
        if (step !== null) steps.push(step);
      }
      return steps.length > 0 ? steps : null;
    }
  }
}

/** The steps that redo `act` (it was undone before). */
export function redoSteps(act: Act): Step[] | null {
  switch (act.kind) {
    case 'shape.create':
      return [{ op: 'shape.create', owner: act.owner, id: act.id, shape: act.shape }];
    case 'text.create':
      return [{ op: 'text.create', owner: act.owner, id: act.id, text: act.text }];
    case 'text.update':
      return [{ op: 'text.update', owner: act.owner, id: act.id, text: act.after }];
    case 'shape.move':
      return [{ op: 'shape.move', owner: act.owner, id: act.id, points: act.after }];
    case 'text.move':
      return [{ op: 'text.move', owner: act.owner, id: act.id, pos: act.after }];
    case 'shape.erase':
      return [{ op: 'shape.delete', owner: act.owner, id: act.id }];
    case 'text.erase':
      return [{ op: 'text.delete', owner: act.owner, id: act.id }];
    case 'clear':
      return [
        ...act.shapes.map((s): Step => ({ op: 'shape.delete', owner: act.owner, id: s.id })),
        ...act.texts.map((t): Step => ({ op: 'text.delete', owner: act.owner, id: t.id })),
      ];
  }
}

/** Own annotation: create it again (no tomb needed). Somebody else's, as the owner of the screen: restore it for its drawer. Otherwise: cannot. */
function reinstateShape(owner: string, e: ErasedShape, self: string): Step | null {
  if (e.drawer === self) return { op: 'shape.create', owner, id: e.id, shape: e.shape };
  if (self === owner) return { op: 'shape.restore', owner, id: e.id, shape: e.shape, drawer: e.drawer };
  return null;
}

function reinstateText(owner: string, e: ErasedText, self: string): Step | null {
  if (e.drawer === self) return { op: 'text.create', owner, id: e.id, text: e.text };
  if (self === owner) return { op: 'text.restore', owner, id: e.id, text: e.text, drawer: e.drawer };
  return null;
}

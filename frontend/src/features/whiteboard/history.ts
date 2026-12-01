/**
 * Personal undo and redo (02 section 5.10: "Client-side personal undo ... is implemented by the client emitting the inverse
 * `wb.object.*` ops"). The stack holds what THIS participant did (create, modify, delete: one entry per gesture), never what
 * the others or the hub's room-wide undo did. Undoing an entry applies the inverse operations, in reverse order, through the
 * same path as a normal edit: `create` is undone by a remove, `delete` by an upsert of the stored body, `modify` by an upsert
 * of the body it had before. The last write the hub applies wins, as for every other edit: an undo that races with another
 * participant's change to the same object overwrites it (and the converse), by design.
 *
 * Bodies are the sanitised objects of the model (immutable, shared), so an entry costs a reference, not a copy; the bytes
 * they hold are still counted (`HISTORY_MAX_BYTES`) because an image is up to 512 KiB, and the oldest entries go first.
 */
import { HISTORY_MAX_BYTES, HISTORY_MAX_ENTRIES } from './constants';

export type HistoryBody = Readonly<Record<string, unknown>>;

export type HistoryOp =
  | { readonly kind: 'create'; readonly id: string; readonly body: HistoryBody }
  | { readonly kind: 'delete'; readonly id: string; readonly body: HistoryBody }
  | { readonly kind: 'modify'; readonly id: string; readonly before: HistoryBody; readonly after: HistoryBody };

/** What one gesture did, in the order it did it. */
export type HistoryEntry = readonly HistoryOp[];

const sizeOfBody = (body: HistoryBody): number => JSON.stringify(body).length;

function sizeOf(entry: HistoryEntry): number {
  let total = 0;
  for (const op of entry) total += op.kind === 'modify' ? sizeOfBody(op.before) + sizeOfBody(op.after) : sizeOfBody(op.body);
  return total;
}

interface Slot {
  readonly entry: HistoryEntry;
  readonly bytes: number;
}

export class PersonalHistory {
  private undoStack: Slot[] = [];
  private redoStack: Slot[] = [];
  private bytes = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly limits: { readonly entries: number; readonly bytes: number } = { entries: HISTORY_MAX_ENTRIES, bytes: HISTORY_MAX_BYTES }) {}

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Test seam: how many entries each stack holds. */
  get depth(): { readonly undo: number; readonly redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }

  /** A new gesture: it can be undone, and what could have been redone is gone. An empty entry is ignored. */
  push(entry: HistoryEntry): void {
    if (entry.length === 0) return;
    const slot = { entry, bytes: sizeOf(entry) };
    this.redoStack = [];
    this.undoStack.push(slot);
    this.bytes = this.undoStack.reduce((sum, s) => sum + s.bytes, 0);
    // the newest entry always stays, however large it is: one image is within the object budget, not the history's
    while (this.undoStack.length > 1 && (this.undoStack.length > this.limits.entries || this.bytes > this.limits.bytes)) {
      const dropped = this.undoStack.shift();
      this.bytes -= dropped?.bytes ?? 0;
    }
    this.notify();
  }

  /** The entry to invert (moved to the redo stack), or `undefined`. */
  takeUndo(): HistoryEntry | undefined {
    const slot = this.undoStack.pop();
    if (!slot) return undefined;
    this.redoStack.push(slot);
    this.bytes -= slot.bytes;
    this.notify();
    return slot.entry;
  }

  /** The entry to apply again (moved back to the undo stack), or `undefined`. */
  takeRedo(): HistoryEntry | undefined {
    const slot = this.redoStack.pop();
    if (!slot) return undefined;
    this.undoStack.push(slot);
    this.bytes += slot.bytes;
    this.notify();
    return slot.entry;
  }

  clear(): void {
    if (this.undoStack.length === 0 && this.redoStack.length === 0) return;
    this.undoStack = [];
    this.redoStack = [];
    this.bytes = 0;
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }
}

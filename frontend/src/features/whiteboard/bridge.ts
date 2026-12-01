/**
 * Fabric <-> board model. The canvas never applies data that does not come from the model (`WhiteboardApi`, P5-T05): every
 * object it shows is either built by a local gesture (tool, import, clone, group) or enlivened from an entry of the model, and
 * every local edit goes out through `api.upsert` / `api.remove`, which sanitise it (types, rules of 02 section 5.10, 512 KiB,
 * images reduced) before it touches the wire. Nothing here parses a remote string as SVG or evaluates it.
 *
 *  - Incoming: `api.subscribe` changes become `refresh(id)`: the authoritative entry is read again (`api.entry(id)`), enlivened
 *    from a CLONE of its body (Fabric may mutate what it is given) and put in place of the object shown. A change that
 *    arrives while the id is being manipulated here (`beginEdit` ... `endEdit`) is not announced by the model at all. A change
 *    flagged `local` is what this canvas already shows: only its bookkeeping is updated.
 *  - Outgoing: a finished gesture calls `commit*`; a refusal (`ok: false`) is reported to the UI and the canvas realigns from
 *    `api.entry(id)`, which is the authority whatever the model announced (a new object that was refused disappears).
 *  - Several asynchronous enlivenings of the same id race: each takes a token, only the latest may touch the canvas.
 *  - Paint order follows `api.ordered()`; objects the model does not know (a vanishing stroke, a shape being dragged) stay
 *    above everything.
 *
 * Interaction mode (`setInteraction`) says what the objects react to: `edit` (select, move, scale), `erase` (hit-tested but
 * not selectable), `draw` and `locked` (inert).
 */
import type { WbChange, WbResult, WhiteboardApi } from '../../app/services';
import { WbTextMaxLen } from '../../core/signaling/protocol.gen';
import { CLONE_OFFSET } from './constants';
import { toFabricBody } from './fabricBody';
import { isActiveSelection, isGroup, type CanvasLike, type FabricLike, type FabricObjectLike } from './fabricTypes';
import type { HistoryBody, HistoryEntry, HistoryOp, PersonalHistory } from './history';

export type Interaction = 'edit' | 'erase' | 'draw' | 'locked';

export type BridgeNotice =
  /** The sanitiser or the hub refused an edit of this client. */
  | { readonly kind: 'rejected'; readonly code: string; readonly retryAfterMs: number | undefined }
  /** An object of the board could not be built by Fabric (hostile or damaged); it stays out of the canvas. */
  | { readonly kind: 'unreadable'; readonly id: string };

export interface BridgeOptions {
  readonly canvas: CanvasLike;
  readonly fabric: FabricLike;
  readonly api: WhiteboardApi;
  readonly history: PersonalHistory;
  notify(notice: BridgeNotice): void;
}

type Body = HistoryBody;

const codePoints = (s: string): number => Array.from(s).length;

export class WhiteboardBridge {
  private readonly byId = new Map<string, FabricObjectLike>();
  private readonly ids = new WeakMap<FabricObjectLike, string>();
  /** The body each id was last built from (reference): a change that brings the same one needs no rebuild. */
  private readonly shown = new Map<string, Body>();
  private readonly tokens = new Map<string, number>();
  /** Ids being manipulated by a gesture of this canvas, with the body they had when it started (`null`: none). */
  private readonly began = new Map<string, Body | null>();
  /** Of those, the ones begun by a transform (moved, scaled, rotated): a pointer release without `modified` cancels them. */
  private readonly transforming = new Set<string>();
  /** Text objects committed by `text:editing:exited`: the `object:modified` that follows it must not send them a second time. */
  private readonly sentOnExit = new WeakSet<FabricObjectLike>();
  private epoch = 0;
  private interaction: Interaction = 'edit';
  private readonly offs: (() => void)[] = [];
  private disposed = false;
  private started = false;

  constructor(private readonly o: BridgeOptions) {}

  // ---- lifecycle ----------------------------------------------------------------------------------------------------

  /** Subscribes to the model and to the canvas, and builds what the model already holds. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const { canvas, api } = this.o;
    this.offs.push(api.subscribe((change) => { this.onChange(change); }));
    for (const name of ['object:moving', 'object:scaling', 'object:rotating', 'object:skewing'] as const) {
      this.offs.push(canvas.on(name, (e) => { this.beginTransform(e.target); }));
    }
    this.offs.push(canvas.on('object:modified', (e) => { void this.onModified(e.target); }));
    this.offs.push(canvas.on('mouse:up', () => { this.cancelUnfinishedTransforms(); }));
    this.offs.push(canvas.on('text:editing:entered', (e) => { this.beginText(e.target); }));
    this.offs.push(canvas.on('text:editing:exited', (e) => { void this.onTextExited(e.target); }));
    for (const [id] of api.ordered()) void this.refresh(id);
  }

  /** Stops listening; the canvas itself is disposed by the owner. Gestures in progress are abandoned (`endEdit(id, false)`). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const id of this.began.keys()) this.o.api.endEdit(id, false);
    this.began.clear();
    this.transforming.clear();
    this.byId.clear();
    this.shown.clear();
    this.tokens.clear();
  }

  // ---- identity -----------------------------------------------------------------------------------------------------

  idOf(object: FabricObjectLike): string | undefined {
    return this.ids.get(object);
  }

  objectOf(id: string): FabricObjectLike | undefined {
    return this.byId.get(id);
  }

  /** Author of a board object (from the model), for the label. */
  authorOf(object: FabricObjectLike): { readonly id: string; readonly name: string } | undefined {
    const id = this.ids.get(object);
    const entry = id === undefined ? undefined : this.o.api.entry(id);
    return entry ? { id: entry.authorId, name: entry.authorName } : undefined;
  }

  /** Objects of the board that the canvas shows right now. */
  get size(): number {
    return this.byId.size;
  }

  // ---- interaction mode ---------------------------------------------------------------------------------------------

  setInteraction(mode: Interaction): void {
    this.interaction = mode;
    const { canvas } = this.o;
    canvas.selection = mode === 'edit';
    if (mode !== 'edit') {
      for (const object of canvas.getObjects()) {
        if (object.isEditing === true) object.exitEditing?.();
      }
      canvas.discardActiveObject();
    }
    for (const object of this.byId.values()) this.applyInteraction(object);
    canvas.requestRenderAll();
  }

  /** Makes an object (built by a tool or enlivened) react as the current mode says. */
  applyInteraction(object: FabricObjectLike): void {
    switch (this.interaction) {
      case 'edit':
        object.set({ selectable: true, evented: true, editable: true, hasControls: true });
        break;
      case 'erase':
        object.set({ selectable: false, evented: true, editable: false });
        break;
      case 'draw':
      case 'locked':
        object.set({ selectable: false, evented: false, editable: false });
        break;
    }
  }

  // ---- incoming -----------------------------------------------------------------------------------------------------

  private onChange(change: WbChange): void {
    if (this.disposed) return;
    switch (change.kind) {
      case 'upsert':
        // `local`: the canvas shows it (a gesture of this client). Remember which body it matches, nothing else.
        if (change.local) {
          if (change.entry.body !== null) this.shown.set(change.id, change.entry.body);
          return;
        }
        void this.refresh(change.id);
        return;
      case 'remove':
        if (!change.local) this.drop(change.id);
        return;
      case 'snapshot':
        for (const id of change.removed) this.drop(id);
        for (const id of change.upserted) void this.refresh(id);
        if (change.reordered) this.restack();
        return;
      case 'clear':
      case 'reset':
        this.dropAll();
        this.o.history.clear();
        return;
    }
  }

  /**
   * Shows what the model says about `id`: builds the object from its body, replacing the one shown, or removes it when the
   * entry is gone or opaque. `force` rebuilds even when the body is the one already shown (realignment after a refusal).
   */
  async refresh(id: string, force = false): Promise<void> {
    if (this.disposed || this.began.has(id)) return;
    const token = this.nextToken(id);
    const entry = this.o.api.entry(id);
    if (!entry || entry.body === null) {
      this.drop(id);
      return;
    }
    const body = entry.body;
    if (!force && this.byId.has(id) && this.shown.get(id) === body) return;
    let built: FabricObjectLike | undefined;
    try {
      [built] = await this.o.fabric.util.enlivenObjects([toFabricBody(body)]);
    } catch {
      if (this.current(id, token)) this.o.notify({ kind: 'unreadable', id });
      return;
    }
    if (!built || !this.current(id, token) || this.began.has(id)) return;
    this.place(id, built, body);
  }

  private nextToken(id: string): number {
    const token = (this.tokens.get(id) ?? 0) + 1;
    this.tokens.set(id, token);
    return token * 1_000_000 + this.epoch;
  }

  /** The enlivening that took `token` is still the latest one for `id` (and the board was not emptied since). */
  private current(id: string, token: number): boolean {
    return !this.disposed && token === (this.tokens.get(id) ?? 0) * 1_000_000 + this.epoch;
  }

  private place(id: string, object: FabricObjectLike, body: Body): void {
    const { canvas } = this.o;
    const old = this.byId.get(id);
    let index = -1;
    if (old) {
      index = canvas.getObjects().indexOf(old);
      canvas.remove(old);
    }
    this.register(id, object);
    this.shown.set(id, body);
    this.applyInteraction(object);
    if (index >= 0) canvas.insertAt(index, object);
    else canvas.add(object);
    this.restack();
    canvas.requestRenderAll();
  }

  private register(id: string, object: FabricObjectLike): void {
    this.byId.set(id, object);
    this.ids.set(object, id);
  }

  private unregister(id: string): FabricObjectLike | undefined {
    const object = this.byId.get(id);
    this.byId.delete(id);
    this.shown.delete(id);
    return object;
  }

  /** Takes `id` off the canvas (and cancels an enlivening in flight). */
  private drop(id: string): void {
    this.nextToken(id);
    const object = this.unregister(id);
    if (object) {
      this.o.canvas.remove(object);
      this.o.canvas.requestRenderAll();
    }
  }

  private dropAll(): void {
    this.epoch++;
    for (const object of this.byId.values()) this.o.canvas.remove(object);
    this.byId.clear();
    this.shown.clear();
    this.tokens.clear();
    this.o.canvas.discardActiveObject();
    this.o.canvas.requestRenderAll();
  }

  /** Puts the board's objects in the paint order of the model (objects the model does not know stay on top). */
  restack(): void {
    const { canvas, api } = this.o;
    const want: FabricObjectLike[] = [];
    for (const [id] of api.ordered()) {
      const object = this.byId.get(id);
      if (object) want.push(object);
    }
    const have = canvas.getObjects().filter((object) => this.ids.has(object));
    if (have.length === want.length && have.every((object, i) => object === want[i])) return;
    want.forEach((object, i) => {
      canvas.moveObjectTo(object, i);
    });
  }

  // ---- outgoing: new objects ----------------------------------------------------------------------------------------

  /**
   * An object built by a gesture (tool, import, clone, group): gets an id, goes on the canvas (on top) and is sent. `id`
   * restores an object under its old id (redo, undo of a delete); `record: false` keeps it out of the personal history.
   */
  async addNew(object: FabricObjectLike, options: { id?: string; record?: boolean } = {}): Promise<WbResult> {
    const id = options.id ?? this.o.api.newObjectId();
    this.register(id, object);
    if (!this.o.canvas.getObjects().includes(object)) this.o.canvas.add(object);
    this.applyInteraction(object);
    const result = await this.send(id, object);
    if (result.ok && options.record !== false) this.pushHistory([{ kind: 'create', id, body: this.bodyOf(id, object) }]);
    return result;
  }

  /** `api.upsert` with the refusal handling: report it and realign the canvas from the model. */
  private async send(id: string, object: FabricObjectLike): Promise<WbResult> {
    const result = await this.o.api.upsert(id, object.toObject());
    if (!result.ok) {
      this.o.notify({ kind: 'rejected', code: result.code, retryAfterMs: result.retryAfterMs });
      this.shown.delete(id);
      await this.realign(id);
    }
    return result;
  }

  /** Back to what the model says (it is the authority): rebuilds the object, or removes it when the model has none. */
  private async realign(id: string): Promise<void> {
    if (this.began.has(id)) {
      this.began.delete(id);
      this.transforming.delete(id);
      this.o.api.endEdit(id, false);
    }
    await this.refresh(id, true);
  }

  /** The body of `id` as the model holds it now, or what the canvas serialises when the model has none. */
  private bodyOf(id: string, object: FabricObjectLike): Body {
    return this.o.api.entry(id)?.body ?? object.toObject();
  }

  private pushHistory(entry: HistoryEntry): void {
    if (!this.disposed) this.o.history.push(entry);
  }

  // ---- outgoing: edits ----------------------------------------------------------------------------------------------

  /** Members of what the pointer manipulates: the objects of an active selection, or the object itself. */
  private membersOf(target: FabricObjectLike): FabricObjectLike[] {
    return isActiveSelection(target) ? [...(target.getObjects?.() ?? [])] : [target];
  }

  private beginTransform(target: FabricObjectLike): void {
    for (const member of this.membersOf(target)) {
      const id = this.ids.get(member);
      if (id === undefined || this.began.has(id)) continue;
      this.began.set(id, this.o.api.entry(id)?.body ?? null);
      this.transforming.add(id);
      this.o.api.beginEdit(id);
    }
  }

  private beginText(target: FabricObjectLike): void {
    const id = this.ids.get(target);
    if (id === undefined || this.began.has(id)) return;
    this.began.set(id, this.o.api.entry(id)?.body ?? null);
    this.o.api.beginEdit(id);
  }

  /** A pointer release that did not end in `object:modified` abandons the transforms it started. */
  private cancelUnfinishedTransforms(): void {
    for (const id of [...this.transforming]) {
      this.transforming.delete(id);
      this.began.delete(id);
      this.o.api.endEdit(id, false);
    }
  }

  private async onModified(target: FabricObjectLike): Promise<void> {
    if (this.disposed || this.sentOnExit.delete(target)) return;
    const { canvas, fabric } = this.o;
    if (!isActiveSelection(target)) {
      await this.commitObjects([target]);
      return;
    }
    // inside an active selection the members carry coordinates relative to it: dissolve it to read board coordinates, then restore it
    const members = this.membersOf(target);
    canvas.discardActiveObject();
    const pending = this.commitObjects(members);
    if (members.length > 1) canvas.setActiveObject(new fabric.ActiveSelection(members, { canvas }));
    await pending;
  }

  /** Sends the final state of objects a gesture changed (one upsert each) and records one history entry for the gesture. */
  private async commitObjects(objects: readonly FabricObjectLike[]): Promise<void> {
    const work: { id: string; before: Body | null; object: FabricObjectLike }[] = [];
    for (const object of objects) {
      const id = this.ids.get(object);
      if (id === undefined) continue;
      const before = this.began.get(id) ?? this.o.api.entry(id)?.body ?? null;
      if (this.began.has(id)) {
        this.began.delete(id);
        this.transforming.delete(id);
        this.o.api.endEdit(id, true);
      }
      work.push({ id, before, object });
    }
    const results = await Promise.all(work.map(({ id, object }) => this.send(id, object)));
    const ops: HistoryOp[] = [];
    work.forEach(({ id, before, object }, i) => {
      if (results[i]?.ok !== true || before === null) return;
      ops.push({ kind: 'modify', id, before, after: this.bodyOf(id, object) });
    });
    this.pushHistory(ops);
  }

  /**
   * Text editing ended. Fabric fires `text:editing:exited` and then, when the text changed, `object:modified`: a NEW object is
   * sent here (and the `object:modified` that follows is skipped), an existing one by that `object:modified`; an emptied one is
   * removed; when nothing changed the hold taken at `text:editing:entered` is released.
   */
  private async onTextExited(target: FabricObjectLike): Promise<void> {
    if (this.disposed) return;
    const id = this.ids.get(target);
    const text = target.text ?? '';
    if (text.trim() === '') {
      if (id === undefined) this.o.canvas.remove(target);
      else await this.removeObjects([target]);
      this.o.canvas.requestRenderAll();
      return;
    }
    if (codePoints(text) > WbTextMaxLen) target.set({ text: Array.from(text).slice(0, WbTextMaxLen).join('') });
    if (id === undefined) {
      this.sentOnExit.add(target);
      await this.addNew(target);
      return;
    }
    // `object:modified` follows synchronously when the text changed and commits it; otherwise release the hold
    queueMicrotask(() => {
      if (this.disposed || !this.began.has(id) || this.transforming.has(id)) return;
      this.began.delete(id);
      this.o.api.endEdit(id, false);
    });
  }

  /** Applies a style to board objects (`props` decides per object, `null` = leave it) and sends them: the colour pickers act on the selection. */
  async restyle(objects: readonly FabricObjectLike[], props: (object: FabricObjectLike) => Record<string, unknown> | null): Promise<void> {
    const targets: FabricObjectLike[] = [];
    for (const object of objects) {
      if (!this.ids.has(object)) continue;
      const patch = props(object);
      if (patch === null) continue;
      object.set(patch);
      targets.push(object);
    }
    if (targets.length === 0) return;
    this.o.canvas.requestRenderAll();
    await this.commitObjects(targets);
  }

  // ---- outgoing: removal, group, clone ------------------------------------------------------------------------------

  /** Deletes objects: off the canvas at once, then `wb.object.remove` for each. A refusal puts the object back (the model decides). */
  async removeObjects(objects: readonly FabricObjectLike[], options: { record?: boolean } = {}): Promise<void> {
    const { canvas, api } = this.o;
    const doomed: { id: string; body: Body | null }[] = [];
    if (canvas.getActiveObjects().some((object) => objects.includes(object))) canvas.discardActiveObject();
    for (const object of objects) {
      canvas.remove(object);
      const id = this.ids.get(object);
      if (id === undefined) continue;
      doomed.push({ id, body: api.entry(id)?.body ?? null });
      this.unregister(id);
      this.nextToken(id);
      if (this.began.has(id)) {
        this.began.delete(id);
        this.transforming.delete(id);
        api.endEdit(id, false);
      }
    }
    canvas.requestRenderAll();
    const results = await Promise.all(doomed.map(({ id }) => api.remove(id)));
    const ops: HistoryOp[] = [];
    for (const [i, result] of results.entries()) {
      const item = doomed[i];
      if (!item) continue;
      if (result.ok) {
        if (item.body !== null) ops.push({ kind: 'delete', id: item.id, body: item.body });
      } else if (result.code !== 'wb.not_found') {
        this.o.notify({ kind: 'rejected', code: result.code, retryAfterMs: result.retryAfterMs });
        void this.refresh(item.id, true);
      }
    }
    if (options.record !== false) this.pushHistory(ops);
  }

  /** The objects a command acts on: the active selection's members, or the active object. */
  selected(): FabricObjectLike[] {
    return this.o.canvas.getActiveObjects().filter((object) => this.ids.has(object));
  }

  /** Two or more objects become one group (one `wb.object.upsert` for the group, then a remove per member). */
  async group(): Promise<boolean> {
    const { canvas, fabric, api } = this.o;
    const members = this.selected();
    if (members.length < 2) return false;
    canvas.discardActiveObject();
    const memberIds = members.map((m) => this.ids.get(m)).filter((id): id is string => id !== undefined);
    const before = memberIds.map((id) => ({ id, body: api.entry(id)?.body ?? null }));
    const group = new fabric.Group(members);
    canvas.remove(...members);
    for (const id of memberIds) {
      this.unregister(id);
      this.nextToken(id);
    }
    const groupId = api.newObjectId();
    this.register(groupId, group);
    canvas.add(group);
    this.applyInteraction(group);
    canvas.setActiveObject(group);
    const result = await this.send(groupId, group);
    if (!result.ok) {
      // the refused group goes (realign) and its members come back from the model, which still has them
      for (const id of memberIds) void this.refresh(id, true);
      return false;
    }
    const removals = await Promise.all(memberIds.map((id) => api.remove(id)));
    const ops: HistoryOp[] = [];
    before.forEach(({ id, body }, i) => {
      if (removals[i]?.ok === true && body !== null) ops.push({ kind: 'delete', id, body });
    });
    ops.push({ kind: 'create', id: groupId, body: this.bodyOf(groupId, group) });
    this.pushHistory(ops);
    return true;
  }

  /** A group becomes its members (one `wb.object.upsert` each, then the group is removed). */
  async ungroup(): Promise<boolean> {
    const { canvas, api } = this.o;
    const group = canvas.getActiveObject();
    if (!group || !isGroup(group)) return false;
    const groupId = this.ids.get(group);
    if (groupId === undefined || !group.removeAll) return false;
    const groupBody = api.entry(groupId)?.body ?? null;
    canvas.discardActiveObject();
    const members = group.removeAll();
    canvas.remove(group);
    this.unregister(groupId);
    this.nextToken(groupId);
    const created: { id: string; object: FabricObjectLike }[] = [];
    for (const member of members) {
      const id = api.newObjectId();
      this.register(id, member);
      canvas.add(member);
      this.applyInteraction(member);
      created.push({ id, object: member });
    }
    const results = await Promise.all(created.map(({ id, object }) => this.send(id, object)));
    const ops: HistoryOp[] = [];
    const removed = await api.remove(groupId);
    if (!removed.ok) this.o.notify({ kind: 'rejected', code: removed.code, retryAfterMs: removed.retryAfterMs });
    else if (groupBody !== null) ops.push({ kind: 'delete', id: groupId, body: groupBody });
    created.forEach(({ id, object }, i) => {
      if (results[i]?.ok === true) ops.push({ kind: 'create', id, body: this.bodyOf(id, object) });
    });
    this.pushHistory(ops);
    return true;
  }

  /** Copies of the selected objects, a little to the side, each a new object. They become the selection. */
  async clone(): Promise<boolean> {
    const { canvas, fabric } = this.o;
    const sources = this.selected();
    if (sources.length === 0) return false;
    canvas.discardActiveObject();
    const copies: FabricObjectLike[] = [];
    for (const source of sources) {
      const copy = await source.clone();
      const left = typeof copy['left'] === 'number' ? copy['left'] : 0;
      const top = typeof copy['top'] === 'number' ? copy['top'] : 0;
      copy.set({ left: left + CLONE_OFFSET, top: top + CLONE_OFFSET });
      copy.setCoords();
      copies.push(copy);
    }
    if (this.disposed) return false;
    const results = await Promise.all(copies.map((copy) => this.addNew(copy, { record: false })));
    const ops: HistoryOp[] = [];
    copies.forEach((copy, i) => {
      const id = this.ids.get(copy);
      if (id !== undefined && results[i]?.ok === true) ops.push({ kind: 'create', id, body: this.bodyOf(id, copy) });
    });
    this.pushHistory(ops);
    const placed = copies.filter((copy, i) => results[i]?.ok === true && this.ids.has(copy));
    if (placed.length === 1 && placed[0]) canvas.setActiveObject(placed[0]);
    else if (placed.length > 1) canvas.setActiveObject(new fabric.ActiveSelection(placed, { canvas }));
    return true;
  }

  // ---- personal undo and redo ---------------------------------------------------------------------------------------

  /** Undoes the last gesture of this participant by applying the inverse operations (newest first). */
  async undo(): Promise<boolean> {
    const entry = this.o.history.takeUndo();
    if (!entry) return false;
    for (const op of [...entry].reverse()) await this.applyInverse(op);
    return true;
  }

  async redo(): Promise<boolean> {
    const entry = this.o.history.takeRedo();
    if (!entry) return false;
    for (const op of entry) await this.applyForward(op);
    return true;
  }

  private applyInverse(op: HistoryOp): Promise<void> {
    switch (op.kind) {
      case 'create':
        return this.remove(op.id);
      case 'delete':
        return this.restore(op.id, op.body);
      case 'modify':
        return this.restore(op.id, op.before);
    }
  }

  private applyForward(op: HistoryOp): Promise<void> {
    switch (op.kind) {
      case 'create':
        return this.restore(op.id, op.body);
      case 'delete':
        return this.remove(op.id);
      case 'modify':
        return this.restore(op.id, op.after);
    }
  }

  private async remove(id: string): Promise<void> {
    const object = this.byId.get(id);
    if (object) await this.removeObjects([object], { record: false });
    else {
      const result = await this.o.api.remove(id);
      if (!result.ok && result.code !== 'wb.not_found') this.o.notify({ kind: 'rejected', code: result.code, retryAfterMs: result.retryAfterMs });
    }
  }

  /** Puts an object back to a stored body, under its id: the canvas first, then the same upsert as any edit. */
  private async restore(id: string, body: Body): Promise<void> {
    let built: FabricObjectLike | undefined;
    try {
      [built] = await this.o.fabric.util.enlivenObjects([toFabricBody(body)]);
    } catch {
      this.o.notify({ kind: 'unreadable', id });
      return;
    }
    if (!built || this.disposed) return;
    const old = this.byId.get(id);
    const { canvas } = this.o;
    let index = -1;
    if (old) {
      index = canvas.getObjects().indexOf(old);
      canvas.remove(old);
    }
    this.register(id, built);
    this.applyInteraction(built);
    if (index >= 0) canvas.insertAt(index, built);
    else canvas.add(built);
    this.nextToken(id);
    await this.send(id, built);
  }

  /** Whether `object` belongs to the board (as opposed to a preview or a vanishing stroke). */
  isBoardObject(object: FabricObjectLike): boolean {
    return this.ids.has(object);
  }
}

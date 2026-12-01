/**
 * The annotation session of a room visit (P5-T08): connects the model (`model.ts`) to the signaling client, the history and the
 * source of inbound facts, and offers the local commands of the overlay.
 *
 * Inbound: a `source` (the facade wires it to `collabStore.attachAnnotate`) hands over every annotation fact in order, the ones that
 * arrived before the session existed first. Frames are already validated and opened by the relay codec (`#clavis`); the model
 * admits them (one point of admission). The session never listens to the annotation frames on the bus itself.
 *
 * Outbound: strokes, the laser and text drafts are events (droppable, throttled to the rates of the generated registry, never queued);
 * everything stored is a request (`retry: yes`, effectively-once across a resume), shown at once (optimistic) and rolled back when the
 * hub refuses. The relay codec seals the bodies on their way out. The checks the hub makes (the screen is shared, the owner allows
 * drawing, the annotation is yours) are made first, so the user gets the refusal at once and the hub is not asked for what it would refuse.
 *
 * Local undo/redo comes from `history.ts`. Time is an injected clock; `dispose` (also on `room.exit`, kick, closed signaling) removes
 * the timers, the listeners and the model.
 */
import type { EventBus } from '../../events/EventBus';
import { SignalingRequestError } from '../../signaling/ack';
import { sanitizeAnnotationBody } from '../../signaling/sealedFields';
import {
  AnnotateStrokePointsMax,
  AnnotationIDPattern,
  C2S_SPECS,
  type C2SMessageType,
  type ErrorCode,
  type ShapeBody,
  type TextBody,
} from '../../signaling/protocol.gen';
import type { SignalingClient } from '../../signaling/SignalingClient';
import { quantize, type Pt } from './coords';
import { History, redoSteps, undoSteps, type Act, type Step } from './history';
import { AnnotationModel } from './model';
import { shapePointsOf } from './simplify';
import { REAL_ANNOTATE_CLOCK, type AnnotateClock, type AnnotateInbound, type StoredItem } from './types';

export type AnnotatePort = Pick<SignalingClient, 'request' | 'send'>;

/** What the session reads about the room (the facade answers from the stores). */
export interface AnnotateEnv {
  selfId(): string | null;
  /** The peer shares its screen right now. */
  sharing(owner: string): boolean;
}

/** Where the inbound facts come from: `attach` hands over the waiting ones first and returns the detach function. */
export interface AnnotateSource {
  attach(sink: (ev: AnnotateInbound) => void): () => void;
}

export type AnnotateResult = { readonly ok: true } | { readonly ok: false; readonly code: ErrorCode; readonly retryAfterMs?: number };
export type CreateResult = (AnnotateResult & { readonly ok: true; readonly id: string }) | Extract<AnnotateResult, { ok: false }>;

export interface AnnotationSessionOptions {
  bus: EventBus;
  client: AnnotatePort;
  env: AnnotateEnv;
  source: AnnotateSource;
  clock?: AnnotateClock;
  /** A fresh `annotationId` (grammar `^[A-Za-z0-9:_-]{1,100}$`). */
  newId?: () => string;
}

export type StrokeKind = 'pencil' | 'highlighter' | 'vanishing';

export interface StrokeStyle {
  readonly tool: StrokeKind;
  readonly color: string;
  /** Normalised width, 0.001..0.05. */
  readonly width: number;
}

/** A stroke in progress: points go out live (throttled); `finish` stores a pencil/highlighter stroke as a shape. */
export interface StrokeStream {
  add(point: Pt): void;
  /** Ends the stroke. Pencil and highlighter strokes become a stored shape (the result); vanishing ink is only relayed (`null`). */
  finish(): Promise<CreateResult | null>;
  /** The stroke is abandoned (permission revoked, pointer cancelled): nothing is stored, the others stop seeing it. */
  cancel(): void;
}

/** A request that hit the client-side rate hint is tried again this many times, waiting what the error says (capped). */
export const RATE_RETRIES = 5;
export const RATE_WAIT_CAP_MS = 5000;
/** Raw pointer samples kept for one stroke (the stored shape is a reduced copy). */
export const STROKE_SAMPLES_MAX = 8192;

const ANNOTATION_ID = new RegExp(AnnotationIDPattern);

const newAnnotationId = (): string => globalThis.crypto.randomUUID();

const localKey = (owner: string, id: string): string => `${owner}\u0000${id}`;

const gapOf = (type: C2SMessageType): number => Math.ceil(1000 / Math.max(1, C2S_SPECS[type].rate));

const failure = (code: ErrorCode, retryAfterMs?: number): Extract<AnnotateResult, { ok: false }> => (retryAfterMs !== undefined ? { ok: false, code, retryAfterMs } : { ok: false, code });

function codeOf(e: unknown): Extract<AnnotateResult, { ok: false }> {
  if (e instanceof SignalingRequestError) {
    const retry = e.detail?.retryAfterMs;
    return failure(e.code, retry);
  }
  return failure('internal');
}

/** A trailing-edge throttle per key on the injected clock: the first call goes at once, later ones within the gap keep only the last. */
class Throttle {
  private readonly slots = new Map<string, { last: number; timer: unknown; pending: (() => void) | null }>();

  constructor(private readonly clock: AnnotateClock) {}

  run(key: string, gapMs: number, fn: () => void): void {
    const now = this.clock.now();
    const slot = this.slots.get(key) ?? { last: Number.NEGATIVE_INFINITY, timer: null, pending: null };
    this.slots.set(key, slot);
    const wait = slot.last + gapMs - now;
    if (wait <= 0 && slot.timer === null) {
      slot.last = now;
      fn();
      return;
    }
    slot.pending = fn;
    slot.timer ??= this.clock.setTimeout(() => {
      slot.timer = null;
      const p = slot.pending;
      slot.pending = null;
      slot.last = this.clock.now();
      p?.();
    }, Math.max(0, wait));
  }

  /** Runs what waits for `key` now (an `end` must not overtake the last points). */
  flush(key: string): void {
    const slot = this.slots.get(key);
    if (slot === undefined) return;
    if (slot.timer !== null) this.clock.clearTimeout(slot.timer);
    slot.timer = null;
    const p = slot.pending;
    slot.pending = null;
    if (p !== null) {
      slot.last = this.clock.now();
      p();
    }
  }

  drop(key: string): void {
    const slot = this.slots.get(key);
    if (slot?.timer !== null && slot !== undefined) this.clock.clearTimeout(slot.timer);
    this.slots.delete(key);
  }

  dispose(): void {
    for (const s of this.slots.values()) if (s.timer !== null) this.clock.clearTimeout(s.timer);
    this.slots.clear();
  }

  get pendingTimers(): number {
    let n = 0;
    for (const s of this.slots.values()) if (s.timer !== null) n++;
    return n;
  }
}

export class AnnotationSession {
  readonly model: AnnotationModel;
  readonly history = new History();

  private readonly clock: AnnotateClock;
  private readonly throttle: Throttle;
  private readonly newId: () => string;
  private readonly offs: (() => void)[] = [];
  /** The timers of the waits for the rate hint, each with the function that ends its wait (dispose resolves them all). */
  private readonly waits = new Map<unknown, () => void>();
  private opSeq = 0;
  /**
   * Optimistic operations whose answer has not come: each one knows how to redo its effect on the model. A replay of `room.joined`
   * (a resume) replaces the picture with the state of the hub, which may or may not include them yet; redoing them keeps the picture of
   * the user what it was, and the answer settles the rest (a refusal rolls it back).
   */
  private readonly unconfirmed = new Map<number, () => void>();
  /** `owner\0id` of the annotations the local user created and the hub has not answered for. */
  private readonly localIds = new Set<string>();
  private readonly streams = new Set<() => void>();
  private roomId: string | null = null;
  private disposed = false;

  constructor(private readonly o: AnnotationSessionOptions) {
    this.clock = o.clock ?? REAL_ANNOTATE_CLOCK;
    this.throttle = new Throttle(this.clock);
    this.newId = o.newId ?? newAnnotationId;
    this.model = new AnnotationModel({ clock: this.clock });
    const bus = o.bus;
    this.offs.push(
      bus.on('room.joined', ({ payload: p }) => {
        // another room: what the user did there cannot be undone here
        if (this.roomId !== null && this.roomId !== p.roomId) this.history.clear();
        this.roomId = p.roomId;
      }),
      bus.on('room.exit', () => {
        this.dispose();
      }),
      bus.on('session.kicked', () => {
        this.dispose();
      }),
      bus.on('signaling.state', ({ state }) => {
        if (state === 'closed') this.dispose();
      }),
    );
    // the source drains what was buffered before this point; the facts that follow come straight in
    this.offs.push(o.source.attach((ev) => {
      this.inbound(ev);
    }));
  }

  private inbound(ev: AnnotateInbound): void {
    if (this.disposed) return;
    this.model.apply(ev);
    if (ev.kind === 'replay') for (const redo of [...this.unconfirmed.values()]) redo();
    if (ev.kind === 'screen_stopped') this.history.forget(ev.owner);
    else if (ev.kind === 'peer_left') this.history.forget(ev.peerId);
  }

  // ---- permissions and checks ---------------------------------------------------------------------------------------------

  /** May the local user draw on the screen of `owner` now (it is shared, and the owner allows it or it is ours)? */
  canDraw(owner: string): boolean {
    return this.checkDraw(owner) === null;
  }

  isOwner(owner: string): boolean {
    const self = this.o.env.selfId();
    return self !== null && self === owner;
  }

  /** May the local user change or remove the annotation? The owner of the screen and the drawer may, and the screen must be shared. */
  canEdit(owner: string, id: string): boolean {
    const item = this.model.get(owner, id);
    const self = this.o.env.selfId();
    return item !== undefined && self !== null && this.o.env.sharing(owner) && (self === owner || self === item.drawer);
  }

  private checkDraw(owner: string): ErrorCode | null {
    if (this.disposed || this.o.env.selfId() === null) return 'client.disconnected';
    if (!this.o.env.sharing(owner)) return 'annotate.not_sharing';
    if (!this.isOwner(owner) && !this.model.allowed(owner)) return 'annotate.forbidden';
    return null;
  }

  private track(redo: () => void): () => void {
    const k = ++this.opSeq;
    this.unconfirmed.set(k, redo);
    return () => {
      this.unconfirmed.delete(k);
    };
  }

  // ---- requests -----------------------------------------------------------------------------------------------------------

  /** Sends a request; a refusal by the client-side rate hint waits the time it names (bounded) and tries again. */
  private async ask(type: C2SMessageType, payload: Parameters<AnnotatePort['request']>[1], retries = RATE_RETRIES): Promise<AnnotateResult> {
    try {
      await this.o.client.request(type, payload);
      return { ok: true };
    } catch (e) {
      const f = codeOf(e);
      if (f.code === 'rate.limited' && retries > 0 && !this.disposed) {
        const wait = Math.min(RATE_WAIT_CAP_MS, Math.max(1, f.retryAfterMs ?? 100));
        await new Promise<void>((resolve) => {
          const h = this.clock.setTimeout(() => {
            this.waits.delete(h);
            resolve();
          }, wait);
          this.waits.set(h, resolve);
        });
        return this.isDisposed() ? failure('client.disconnected') : this.ask(type, payload, retries - 1);
      }
      return f;
    }
  }

  // ---- stored annotations: shapes -------------------------------------------------------------------------------------------

  /** Stores a shape drawn by the local user (any tool). The result carries the new `annotationId`. */
  async createShape(owner: string, shape: ShapeBody): Promise<CreateResult> {
    const refused = this.checkDraw(owner);
    if (refused !== null) return failure(refused);
    const body = this.cleanShape(shape);
    if (body === null) return failure('protocol.invalid_payload');
    const id = this.newId();
    const r = await this.doCreateShape(owner, id, body, undefined);
    if (!r.ok) return r;
    this.history.push({ kind: 'shape.create', owner, id, shape: body });
    return { ok: true, id };
  }

  private cleanShape(shape: ShapeBody): ShapeBody | null {
    const points = shape.points.map((p) => ({ x: quantize(p.x), y: quantize(p.y) }));
    const clean = sanitizeAnnotationBody('shape', { ...shape, points });
    return clean === null ? null : (clean as ShapeBody);
  }

  /** Optimistic create + request; `restoreFor` names the drawer for a `restore` (owner only). */
  private doCreateShape(owner: string, id: string, shape: ShapeBody, restoreFor: string | undefined): Promise<AnnotateResult> {
    const self = this.o.env.selfId();
    if (self === null) return Promise.resolve(failure('client.disconnected'));
    if (this.model.has(owner, id)) return Promise.resolve({ ok: true });
    const put = this.model.putShape({ owner, id, drawer: restoreFor ?? self, ...shape });
    if (put === 'limit') return Promise.resolve(failure('annotate.limit_reached'));
    if (put === 'exists') return Promise.resolve({ ok: true });
    this.model.endPreview(owner, self);
    const drawer = restoreFor ?? self;
    const key = localKey(owner, id);
    this.localIds.add(key);
    const done = this.track(() => {
      if (!this.model.has(owner, id)) this.model.putShape({ owner, id, drawer, ...shape });
    });
    const sent =
      restoreFor === undefined
        ? this.ask('annotate.shape.create', { screenOwnerId: owner, annotationId: id, shape })
        : this.ask('annotate.shape.restore', { screenOwnerId: owner, annotationId: id, shape, drawerId: restoreFor });
    return sent.then((r) => {
      done();
      this.localIds.delete(key);
      if (!r.ok) this.model.remove(owner, id); // the hub refused: the picture goes back to what it confirmed
      return r;
    });
  }

  async moveShape(owner: string, id: string, points: readonly Pt[]): Promise<AnnotateResult> {
    const before = this.model.shape(owner, id);
    if (before === undefined) return failure('annotate.not_found');
    if (!this.canEdit(owner, id)) return failure(this.o.env.sharing(owner) ? 'annotate.forbidden' : 'annotate.not_sharing');
    const clean = sanitizeAnnotationBody('points', points.map((p) => ({ x: quantize(p.x), y: quantize(p.y) })));
    if (clean === null) return failure('protocol.invalid_payload');
    const r = await this.doMoveShape(owner, id, clean as Pt[]);
    if (r.ok) this.history.push({ kind: 'shape.move', owner, id, before: before.points, after: clean as Pt[] });
    return r;
  }

  private doMoveShape(owner: string, id: string, points: readonly Pt[]): Promise<AnnotateResult> {
    const before = this.model.shape(owner, id);
    if (before === undefined) return Promise.resolve({ ok: true });
    this.model.setShapePoints(owner, id, points);
    const done = this.track(() => {
      this.model.setShapePoints(owner, id, points);
    });
    return this.ask('annotate.shape.move', { screenOwnerId: owner, annotationId: id, points: [...points] }).then((r) => {
      done();
      if (!r.ok && r.code !== 'annotate.not_found') this.model.setShapePoints(owner, id, before.points);
      return r;
    });
  }

  /** Removes a shape (the eraser, or the owner removing any). Undoable. */
  async deleteShape(owner: string, id: string): Promise<AnnotateResult> {
    const item = this.model.shape(owner, id);
    if (item === undefined) return failure('annotate.not_found');
    if (!this.canEdit(owner, id)) return failure(this.o.env.sharing(owner) ? 'annotate.forbidden' : 'annotate.not_sharing');
    const r = await this.doDelete(owner, id);
    if (r.ok) this.history.push({ kind: 'shape.erase', owner, drawer: item.drawer, id, shape: shapeBodyOf(item) });
    return r;
  }

  /** Optimistic removal + request; a hub that no longer has it (`not_found`) is the state we wanted. */
  private doDelete(owner: string, id: string): Promise<AnnotateResult> {
    const item = this.model.get(owner, id);
    if (item === undefined) return Promise.resolve({ ok: true });
    this.model.remove(owner, id);
    const done = this.track(() => {
      this.model.remove(owner, id);
    });
    const type = item.kind === 'shape' ? 'annotate.shape.delete' : 'annotate.text.delete';
    return this.ask(type, { screenOwnerId: owner, annotationId: id }).then((r) => {
      done();
      if (r.ok) return r;
      if (r.code === 'annotate.not_found') return { ok: true } as const;
      this.putBack(item);
      return r;
    });
  }

  private putBack(item: StoredItem): void {
    if (item.kind === 'shape') this.model.putShape({ owner: item.owner, id: item.id, drawer: item.drawer, tool: item.tool, color: item.color, width: item.width, points: item.points });
    else this.model.putText({ owner: item.owner, id: item.id, drawer: item.drawer, body: item.body });
  }

  /**
   * Removes what `match` selects, asks the hub, and settles. The hub does not send the copy of a clear to the one who asked it, so
   * whatever it delivered while the request was out (another member's create that it ordered BEFORE the clear) has to be cleared here
   * at the answer; what the local user created after asking is still in flight (`localIds`) and stays, the hub orders it after.
   */
  private async runClear(owner: string, kind: 'shape' | 'text', type: 'annotate.shape.clear' | 'annotate.text.clear', match: (it: StoredItem) => boolean): Promise<{ result: AnnotateResult; gone: StoredItem[] }> {
    const self = this.o.env.selfId();
    const gone = this.model.removeWhere(owner, kind, match);
    const done = this.track(() => {
      this.model.removeWhere(owner, kind, match);
    });
    const result = await this.ask(type, { screenOwnerId: owner });
    done();
    if (!result.ok) {
      for (const it of gone) this.putBack(it);
      return { result, gone: [] };
    }
    const late = this.model.removeWhere(owner, kind, (it) => match(it) && it.drawer !== self && !this.localIds.has(localKey(owner, it.id)));
    return { result, gone: [...gone, ...late] };
  }

  /** Clears the shapes: all of them for the owner of the screen, the user's own for anybody else. Undoable. */
  async clearShapes(owner: string): Promise<AnnotateResult> {
    const refused = this.checkClear(owner);
    if (refused !== null) return failure(refused);
    const self = this.o.env.selfId();
    const all = this.isOwner(owner);
    const { result, gone } = await this.runClear(owner, 'shape', 'annotate.shape.clear', (it) => all || it.drawer === self);
    if (result.ok && gone.length > 0) this.history.push({ kind: 'clear', owner, shapes: gone.filter(isShape).map((x) => ({ id: x.id, drawer: x.drawer, shape: shapeBodyOf(x) })), texts: [] });
    return result;
  }

  /** Clears every text of the screen: the owner only. Undoable. */
  async clearTexts(owner: string): Promise<AnnotateResult> {
    const refused = this.checkClear(owner);
    if (refused !== null) return failure(refused);
    if (!this.isOwner(owner)) return failure('annotate.forbidden');
    const { result, gone } = await this.runClear(owner, 'text', 'annotate.text.clear', () => true);
    if (result.ok && gone.length > 0) this.history.push({ kind: 'clear', owner, shapes: [], texts: gone.filter(isText).map((x) => ({ id: x.id, drawer: x.drawer, text: { ...x.body } })) });
    return result;
  }

  /** A clear needs a shared screen but not the permission to draw (a drawer may always remove its own). */
  private checkClear(owner: string): ErrorCode | null {
    if (this.disposed || this.o.env.selfId() === null) return 'client.disconnected';
    return this.o.env.sharing(owner) ? null : 'annotate.not_sharing';
  }

  // ---- stored annotations: texts --------------------------------------------------------------------------------------------

  /** `id` lets the editor reuse the id of the draft the others have been watching (it must be free and match the grammar). */
  async createText(owner: string, text: TextBody, id?: string): Promise<CreateResult> {
    const refused = this.checkDraw(owner);
    if (refused !== null) return failure(refused);
    const body = this.cleanText(text);
    if (body === null) return failure('protocol.invalid_payload');
    if (id !== undefined && (!ANNOTATION_ID.test(id) || this.model.has(owner, id))) return failure('annotate.exists');
    id ??= this.newId();
    const r = await this.doCreateText(owner, id, body, undefined);
    if (!r.ok) return r;
    this.history.push({ kind: 'text.create', owner, id, text: body });
    return { ok: true, id };
  }

  private cleanText(text: TextBody): TextBody | null {
    const clean = sanitizeAnnotationBody('text', { ...text, x: quantize(text.x), y: quantize(text.y) });
    return clean === null ? null : (clean as TextBody);
  }

  private doCreateText(owner: string, id: string, text: TextBody, restoreFor: string | undefined): Promise<AnnotateResult> {
    const self = this.o.env.selfId();
    if (self === null) return Promise.resolve(failure('client.disconnected'));
    if (this.model.has(owner, id)) return Promise.resolve({ ok: true });
    const put = this.model.putText({ owner, id, drawer: restoreFor ?? self, body: text });
    if (put === 'limit') return Promise.resolve(failure('annotate.limit_reached'));
    if (put === 'exists') return Promise.resolve({ ok: true });
    this.throttle.drop(`draft:${owner}:${id}`);
    const drawer = restoreFor ?? self;
    const key = localKey(owner, id);
    this.localIds.add(key);
    const done = this.track(() => {
      if (!this.model.has(owner, id)) this.model.putText({ owner, id, drawer, body: text });
    });
    const sent =
      restoreFor === undefined
        ? this.ask('annotate.text.create', { screenOwnerId: owner, annotationId: id, text })
        : this.ask('annotate.text.restore', { screenOwnerId: owner, annotationId: id, text, drawerId: restoreFor });
    return sent.then((r) => {
      done();
      this.localIds.delete(key);
      if (!r.ok) this.model.remove(owner, id);
      return r;
    });
  }

  /** Replaces the whole body of a text (the hub wants the full body, so that a sealed update works). */
  async updateText(owner: string, id: string, text: TextBody): Promise<AnnotateResult> {
    const before = this.model.text(owner, id);
    if (before === undefined) return failure('annotate.not_found');
    if (!this.canEdit(owner, id)) return failure(this.o.env.sharing(owner) ? 'annotate.forbidden' : 'annotate.not_sharing');
    const body = this.cleanText(text);
    if (body === null) return failure('protocol.invalid_payload');
    const r = await this.doUpdateText(owner, id, body);
    if (r.ok) this.history.push({ kind: 'text.update', owner, id, before: { ...before.body }, after: body });
    return r;
  }

  private doUpdateText(owner: string, id: string, text: TextBody): Promise<AnnotateResult> {
    const before = this.model.text(owner, id);
    if (before === undefined) return Promise.resolve({ ok: true });
    this.model.setTextBody(owner, id, text);
    this.throttle.drop(`draft:${owner}:${id}`);
    const done = this.track(() => {
      this.model.setTextBody(owner, id, text);
    });
    return this.ask('annotate.text.update', { screenOwnerId: owner, annotationId: id, text }).then((r) => {
      done();
      if (!r.ok && r.code !== 'annotate.not_found') this.model.setTextBody(owner, id, before.body);
      return r;
    });
  }

  async moveText(owner: string, id: string, pos: Pt): Promise<AnnotateResult> {
    const before = this.model.text(owner, id);
    if (before === undefined) return failure('annotate.not_found');
    if (!this.canEdit(owner, id)) return failure(this.o.env.sharing(owner) ? 'annotate.forbidden' : 'annotate.not_sharing');
    const to = { x: quantize(pos.x), y: quantize(pos.y) };
    const r = await this.doMoveText(owner, id, to);
    if (r.ok) this.history.push({ kind: 'text.move', owner, id, before: { x: before.body.x, y: before.body.y }, after: to });
    return r;
  }

  /**
   * A text is moved with `annotate.text.update` and the WHOLE body at the new position, never with `annotate.text.move`: the hub cannot
   * merge a position into a sealed body (`#clavis`), so a `text.move` would be shown to the room as it happens but a member who joins or
   * resumes would get the old position from the replay. An update is replayed exactly, sealed or not.
   */
  private doMoveText(owner: string, id: string, pos: Pt): Promise<AnnotateResult> {
    const before = this.model.text(owner, id);
    if (before === undefined) return Promise.resolve({ ok: true });
    return this.doUpdateText(owner, id, { ...before.body, x: pos.x, y: pos.y });
  }

  async deleteText(owner: string, id: string): Promise<AnnotateResult> {
    const item = this.model.text(owner, id);
    if (item === undefined) return failure('annotate.not_found');
    if (!this.canEdit(owner, id)) return failure(this.o.env.sharing(owner) ? 'annotate.forbidden' : 'annotate.not_sharing');
    const r = await this.doDelete(owner, id);
    if (r.ok) this.history.push({ kind: 'text.erase', owner, drawer: item.drawer, id, text: { ...item.body } });
    return r;
  }

  /** A fresh `annotationId`, for an editor that drafts before it creates. */
  newAnnotationId(): string {
    return this.newId();
  }

  // ---- the owner's switch ---------------------------------------------------------------------------------------------------

  /** The owner of the screen lets the others draw (`true`) or not. The hub echoes it to everybody, the sender included. */
  async setAllowed(owner: string, allowed: boolean): Promise<AnnotateResult> {
    if (this.disposed || this.o.env.selfId() === null) return failure('client.disconnected');
    if (!this.isOwner(owner)) return failure('annotate.forbidden');
    if (!this.o.env.sharing(owner)) return failure('annotate.not_sharing');
    const was = this.model.allowed(owner);
    this.model.setAllowed(owner, allowed);
    const r = await this.ask('annotate.permissions', { screenOwnerId: owner, allowed });
    if (!r.ok) this.model.setAllowed(owner, was);
    return r;
  }

  // ---- undo / redo ----------------------------------------------------------------------------------------------------------

  async undo(owner: string): Promise<AnnotateResult> {
    return this.replayAct(owner, 'undo');
  }

  async redo(owner: string): Promise<AnnotateResult> {
    return this.replayAct(owner, 'redo');
  }

  private async replayAct(owner: string, dir: 'undo' | 'redo'): Promise<AnnotateResult> {
    const self = this.o.env.selfId();
    if (this.disposed || self === null) return failure('client.disconnected');
    if (!this.o.env.sharing(owner)) return failure('annotate.not_sharing');
    const act: Act | undefined = dir === 'undo' ? this.history.takeUndo(owner) : this.history.takeRedo(owner);
    if (act === undefined) return failure('annotate.not_found');
    const steps = dir === 'undo' ? undoSteps(act, self) : redoSteps(act);
    if (steps === null) return failure('annotate.forbidden'); // this user could not do it: the act is dropped
    let last: AnnotateResult = { ok: true };
    for (const step of steps) {
      last = await this.runStep(step);
      if (!last.ok) {
        // drawing was switched off or the quota is full: the act can be tried again later
        if (last.code === 'annotate.forbidden' || last.code === 'annotate.limit_reached' || last.code === 'rate.limited') this.history.putBack(act, dir === 'undo' ? 'undo' : 'redo');
        return last;
      }
    }
    if (dir === 'undo') this.history.undone(act);
    else this.history.redone(act);
    return last;
  }

  private runStep(step: Step): Promise<AnnotateResult> {
    const o = step.owner;
    switch (step.op) {
      case 'shape.create':
        return this.doCreateShape(o, step.id, step.shape, undefined);
      case 'shape.restore':
        return this.doCreateShape(o, step.id, step.shape, step.drawer);
      case 'shape.delete':
      case 'text.delete':
        return this.doDelete(o, step.id);
      case 'shape.move':
        return this.doMoveShape(o, step.id, step.points);
      case 'text.create':
        return this.doCreateText(o, step.id, step.text, undefined);
      case 'text.restore':
        return this.doCreateText(o, step.id, step.text, step.drawer);
      case 'text.update':
        return this.doUpdateText(o, step.id, step.text);
      case 'text.move':
        return this.doMoveText(o, step.id, step.pos);
    }
  }

  // ---- live: strokes, laser, drafts -----------------------------------------------------------------------------------------

  /** Starts a stroke on the screen of `owner`; `null` when the user may not draw there (nothing is shown or sent). */
  beginStroke(owner: string, style: StrokeStyle): StrokeStream | null {
    const self = this.o.env.selfId();
    if (self === null || this.checkDraw(owner) !== null) return null;
    const key = `stroke:${owner}`;
    const wireTool = style.tool === 'vanishing' ? 'vanishing' : 'pen';
    const color = style.color;
    const width = style.width;
    const raw: Pt[] = [];
    let sent = 0;
    let closed = false;

    /** Sends what has not gone out yet as segments of at most 128 points (each starts with the last point of the previous one). */
    const flush = (end: boolean): void => {
      let wrote = false;
      while (sent < raw.length) {
        const carry = sent > 0 ? 1 : 0;
        const take = raw.slice(sent, sent + AnnotateStrokePointsMax - carry);
        const pts = (carry === 1 ? [raw[sent - 1] as Pt] : []).concat(take);
        sent += take.length;
        this.o.client.send('annotate.stroke', {
          screenOwnerId: owner,
          stroke: { tool: wireTool, points: pts.map((p) => ({ x: quantize(p.x), y: quantize(p.y) })), color, width },
          end: end && sent >= raw.length,
        });
        wrote = true;
      }
      const lastPt = raw[raw.length - 1];
      if (end && !wrote && lastPt !== undefined) {
        // everything went out already: the protocol wants a point in the segment that carries the end
        this.o.client.send('annotate.stroke', {
          screenOwnerId: owner,
          stroke: { tool: wireTool, points: [{ x: quantize(lastPt.x), y: quantize(lastPt.y) }], color, width },
          end: true,
        });
      }
    };
    const stop = (): void => {
      closed = true;
      this.throttle.drop(key);
      this.streams.delete(cancel);
    };
    const cancel = (): void => {
      if (closed) return;
      this.throttle.flush(key);
      flush(true);
      this.model.liveSegment(owner, self, { tool: wireTool, points: [] }, true);
      this.model.endPreview(owner, self);
      stop();
    };
    this.streams.add(cancel);

    return {
      add: (point) => {
        if (closed || this.disposed || raw.length >= STROKE_SAMPLES_MAX) return;
        raw.push(point);
        this.model.liveSegment(owner, self, { tool: wireTool, points: [point], color, width }, false);
        this.throttle.run(key, gapOf('annotate.stroke'), () => {
          if (!closed) flush(false);
        });
      },
      finish: () => {
        if (closed) return Promise.resolve(null);
        this.throttle.flush(key);
        // a pencil/highlighter stroke is stored first (the request is on its way when createShape returns its promise) ...
        const result: Promise<CreateResult | null> =
          style.tool === 'vanishing' ? Promise.resolve(null) : this.createShape(owner, { tool: style.tool, color, width, points: shapePointsOf(raw) });
        // ... then the others are told the stroke is over, so the live preview gives way to the stored shape
        flush(true);
        this.model.liveSegment(owner, self, { tool: wireTool, points: [] }, true);
        this.model.endPreview(owner, self);
        stop();
        return result;
      },
      cancel,
    };
  }

  /** The laser pointer of the local user is at `point` (normalised). Shown at once, throttled on the wire. */
  laser(owner: string, point: Pt): void {
    const self = this.o.env.selfId();
    if (self === null || this.checkDraw(owner) !== null) return;
    const p = { x: quantize(point.x), y: quantize(point.y) };
    this.model.liveLaser(owner, self, p, false);
    this.throttle.run(`laser:${owner}`, gapOf('annotate.laser'), () => {
      this.o.client.send('annotate.laser', { screenOwnerId: owner, point: p, end: false });
    });
  }

  /** The laser pointer left the picture or was released. */
  laserEnd(owner: string, point: Pt): void {
    const self = this.o.env.selfId();
    if (self === null || this.checkDraw(owner) !== null) return;
    const p = { x: quantize(point.x), y: quantize(point.y) };
    this.throttle.flush(`laser:${owner}`);
    this.throttle.drop(`laser:${owner}`);
    this.model.liveLaser(owner, self, p, true);
    this.o.client.send('annotate.laser', { screenOwnerId: owner, point: p, end: true });
  }

  /** The text being typed (shown to the others as it is typed, throttled). An empty body withdraws the draft. */
  draftText(owner: string, id: string, text: TextBody): void {
    if (this.checkDraw(owner) !== null) return; // the hub refuses a draft without the permission to draw, also over one's own text
    const body = sanitizeAnnotationBody('draft', { ...text, x: quantize(text.x), y: quantize(text.y) });
    if (body === null) return;
    this.throttle.run(`draft:${owner}:${id}`, gapOf('annotate.text.draft'), () => {
      this.o.client.send('annotate.text.draft', { screenOwnerId: owner, annotationId: id, text: body as TextBody });
    });
  }

  /** The editor closed without a text: the others stop seeing the draft. */
  withdrawDraft(owner: string, id: string, text: TextBody): void {
    const key = `draft:${owner}:${id}`;
    this.throttle.drop(key);
    if (this.checkDraw(owner) !== null) return;
    const body = sanitizeAnnotationBody('draft', { ...text, text: '', x: quantize(text.x), y: quantize(text.y) });
    if (body !== null) this.o.client.send('annotate.text.draft', { screenOwnerId: owner, annotationId: id, text: body as TextBody });
  }

  /** The permission was revoked, the screen stopped, the overlay closes: strokes in progress are abandoned. */
  cancelStrokes(): void {
    for (const cancel of [...this.streams]) cancel();
  }

  // ---- end ------------------------------------------------------------------------------------------------------------------

  private isDisposed(): boolean {
    return this.disposed;
  }

  /** Timers of the session that are still armed (a test seam: zero after `dispose`). */
  get timersPending(): number {
    return this.throttle.pendingTimers + this.waits.size + (this.model.timerPending ? 1 : 0);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    // a request waiting for the rate hint is answered with `client.disconnected` instead of being left hanging
    for (const [h, resolve] of [...this.waits]) {
      this.clock.clearTimeout(h);
      resolve();
    }
    this.waits.clear();
    this.unconfirmed.clear();
    this.localIds.clear();
    this.streams.clear();
    this.throttle.dispose();
    this.history.clear();
    this.model.dispose();
  }
}

const isShape = (i: StoredItem): i is Extract<StoredItem, { kind: 'shape' }> => i.kind === 'shape';
const isText = (i: StoredItem): i is Extract<StoredItem, { kind: 'text' }> => i.kind === 'text';

function shapeBodyOf(s: Extract<StoredItem, { kind: 'shape' }>): ShapeBody {
  return { tool: s.tool, color: s.color, width: s.width, points: s.points.map((p) => ({ x: p.x, y: p.y })) };
}

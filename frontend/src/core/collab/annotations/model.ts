/**
 * The annotation model of a room (P5-T08, 02 section 5.11): what is drawn on each shared screen, by whom, and the live layer
 * (strokes being drawn, vanishing ink, laser dots, text drafts) that exists for a second or two and is never stored.
 *
 * ONE point of admission. Everything that can become part of the picture goes through `apply` (a frame, the replay of
 * `room.joined`, the end of a screen, the departure of a peer) or through the `put*`/`set*` methods that the local commands use,
 * and every body is sanitised by the rules of the hub (`sanitizeAnnotationBody`) before it is kept; a body that is still sealed
 * (no key in this room) or that breaks the rules is counted and left out, it never breaks the model.
 *
 *  - Identity comes from the envelope `senderId` (server-set), never from the payload, except `restore`, where the owner (the
 *    sender, checked) names the drawer it re-creates the annotation for. The authorisation rules of the hub are checked again
 *    on the receiving side (owner of the screen, or the drawer of the annotation, or anybody while the owner allows drawing).
 *  - Operations on ids that are not there are ignored (an update that overtook a delete, a replay applied twice).
 *  - The room quotas of the spec (500 shapes, 200 texts) bound the memory; the live layer is bounded too (64 strokes per screen, 128
 *    laser dots per drawer, 32 drafts per screen, 2048 points per stroke).
 *  - Time is an injected clock with ONE timer: it fires at the earliest expiry of the live layer and nothing else keeps running;
 *    `dispose` removes it.
 *
 * Plain TypeScript: no DOM, no React, no stores.
 */
import { AnnotateShapePointsMax, type AnnotationsState, type ShapeBody, type TextBody } from '../../signaling/protocol.gen';
import { isRecord, isSealedShape } from '../../signaling/payloads';
import { sanitizeAnnotationBody } from '../../signaling/sealedFields';
import {
  REAL_ANNOTATE_CLOCK,
  type AnnotateClock,
  type AnnotateFrame,
  type AnnotateInbound,
  type IgnoreReason,
  type LaserDot,
  type LaserTrail,
  type LiveStroke,
  type ModelCounts,
  type Pt,
  type ScreenView,
  type ShapeItem,
  type StoredItem,
  type TextDraft,
  type TextItem,
} from './types';

// ---- limits and times ----------------------------------------------------------------------------------------------

/** A vanishing stroke disappears this long after its last segment. */
export const VANISH_MS = 5000;
/** A laser dot lives this long. */
export const LASER_MS = 1000;
/** A pen preview whose `end` never came (frames of this kind are droppable) is removed after this idle time. */
export const STROKE_STALE_MS = 10_000;
/** A text draft that is not updated, created or cleared is removed after this idle time. */
export const DRAFT_STALE_MS = 10_000;
/** The last second of a vanishing stroke or a laser trail is a fade-out (the renderer reads `expiresAt`). */
export const FADE_MS = 1000;

/**
 * The most shapes and texts the model keeps: a SAFETY ceiling against a hostile server, not the quota of the room. The quota (500 and 200
 * by default, `annotations.max_*` of the server config up to 100 000) and the byte budget of the stored state (256 KiB) belong to the hub,
 * which is the authority: what it delivers is shown, what it refuses comes back as `annotate.limit_reached`. Ten times the defaults of
 * 02 section 5.11 is far above anything a 256 KiB state holds.
 */
export const SHAPES_MAX = 5000;
export const TEXTS_MAX = 2000;
export const LIVE_STROKES_MAX = 64;
export const LASER_DOTS_MAX = 128;
export const DRAFTS_MAX = 32;
/** Points of a live stroke (the same ceiling as a stored shape). */
export const LIVE_POINTS_MAX = AnnotateShapePointsMax;

export const DEFAULT_STROKE_COLOR = '#4f8fd6';
export const DEFAULT_STROKE_WIDTH = 0.004;

export type PutResult = 'ok' | 'exists' | 'limit';

const REASONS: readonly IgnoreReason[] = ['unreadable', 'invalid', 'forbidden', 'unknown', 'exists', 'limit', 'unattributed'];
const blankIgnored = (): Record<IgnoreReason, number> => Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<IgnoreReason, number>;

/** Mutable state of one shared screen; the views handed out are immutable copies. */
interface Screen {
  rev: number;
  shapes: Map<string, ShapeItem>;
  texts: Map<string, TextItem>;
  strokes: LiveStroke[];
  lasers: Map<string, LaserTrail>;
  drafts: Map<string, TextDraft>;
  view: ScreenView | null;
}

const newScreen = (): Screen => ({ rev: 0, shapes: new Map(), texts: new Map(), strokes: [], lasers: new Map(), drafts: new Map(), view: null });

const EMPTY_VIEW: ScreenView = Object.freeze({
  owner: '',
  allowed: true,
  rev: 0,
  shapes: [],
  texts: [],
  strokes: [],
  lasers: [],
  drafts: [],
  animating: false,
});

const isSealedBody = (v: unknown): boolean => isRecord(v) && 'enc' in v;

export interface AnnotationModelOptions {
  clock?: AnnotateClock;
  /** Test seam: the safety ceilings. */
  limits?: { shapes: number; texts: number };
}

export class AnnotationModel {
  private readonly clock: AnnotateClock;
  private readonly limits: { shapes: number; texts: number };
  private readonly screens = new Map<string, Screen>();
  /** Owners that turned drawing off for the others. */
  private readonly disabled = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private strokeKey = 0;
  private unreadable = 0;
  private readonly ignored = blankIgnored();
  private timer: unknown = null;
  private timerAt = Infinity;
  private disposed = false;
  private batch = 0;
  private dirty = false;

  constructor(options: AnnotationModelOptions = {}) {
    this.clock = options.clock ?? REAL_ANNOTATE_CLOCK;
    this.limits = options.limits ?? { shapes: SHAPES_MAX, texts: TEXTS_MAX };
  }

  // ---- reads ---------------------------------------------------------------------------------------------------------

  /** The picture of one screen. The same object until something on that screen changes (`useSyncExternalStore`-friendly). */
  view(owner: string): ScreenView {
    const s = this.screens.get(owner);
    if (s === undefined) return EMPTY_VIEW;
    if (s.view !== null) return s.view;
    const now = this.clock.now();
    const strokes = s.strokes.filter((l) => l.expiresAt > now);
    const lasers = [...s.lasers.values()].filter((l) => l.expiresAt > now);
    const drafts = [...s.drafts.values()].filter((d) => d.expiresAt > now);
    s.view = Object.freeze({
      owner,
      allowed: !this.disabled.has(owner),
      rev: s.rev,
      shapes: [...s.shapes.values()],
      texts: [...s.texts.values()],
      strokes,
      lasers,
      drafts,
      animating: strokes.some((l) => l.tool === 'vanishing') || lasers.length > 0,
    });
    return s.view;
  }

  allowed(owner: string): boolean {
    return !this.disabled.has(owner);
  }

  shape(owner: string, id: string): ShapeItem | undefined {
    return this.screens.get(owner)?.shapes.get(id);
  }

  text(owner: string, id: string): TextItem | undefined {
    return this.screens.get(owner)?.texts.get(id);
  }

  get(owner: string, id: string): StoredItem | undefined {
    return this.shape(owner, id) ?? this.text(owner, id);
  }

  /** Screens with something on them (stored or live), or with drawing turned off. */
  owners(): string[] {
    return [...new Set([...this.screens.keys(), ...this.disabled])];
  }

  counts(): ModelCounts {
    let shapes = 0;
    let texts = 0;
    for (const s of this.screens.values()) {
      shapes += s.shapes.size;
      texts += s.texts.size;
    }
    return { shapes, texts, unreadable: this.unreadable, ignored: { ...this.ignored } };
  }

  /** The id is in use on this screen, by a shape or a text (one id space per screen: the sealed binding is `owner:id`). */
  has(owner: string, id: string): boolean {
    const s = this.screens.get(owner);
    return s !== undefined && (s.shapes.has(id) || s.texts.has(id));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- inbound -------------------------------------------------------------------------------------------------------

  /** Applies one fact of the room. Never throws; anything that is not acceptable is counted in `counts().ignored`. */
  apply(ev: AnnotateInbound): void {
    if (this.disposed) return;
    this.batched(() => {
      switch (ev.kind) {
        case 'replay':
          this.replay(ev.state);
          break;
        case 'screen_stopped':
          this.dropScreen(ev.owner);
          break;
        case 'peer_left':
          this.peerLeft(ev.peerId);
          break;
        case 'frame':
          this.applyFrame(ev);
          break;
      }
    });
  }

  private applyFrame(f: AnnotateFrame): void {
    const at = this.clock.now();
    const sender = f.senderId;
    // the cleanup of the hub for the texts of a departed drawer is the one frame without a sender (annotate.go: annAfterLeft)
    if (sender === undefined && f.type !== 'annotate.text.delete') { this.ignore('unattributed'); return; }
    switch (f.type) {
      case 'annotate.permissions': {
        const { screenOwnerId: owner, allowed } = f.payload;
        if (sender !== owner) { this.ignore('forbidden'); return; }
        this.setAllowed(owner, allowed);
        return;
      }
      case 'annotate.stroke': {
        const { screenOwnerId: owner, stroke, end } = f.payload;
        if (!this.mayDraw(owner, sender)) { this.ignore('forbidden'); return; }
        const body = this.body('stroke', stroke);
        if (body !== null && sender !== undefined) this.liveSegment(owner, sender, body as StrokeBodyLike, end, at);
        return;
      }
      case 'annotate.laser': {
        const { screenOwnerId: owner, point, end } = f.payload;
        if (!this.mayDraw(owner, sender)) { this.ignore('forbidden'); return; }
        const body = this.body('point', point);
        if (body !== null && sender !== undefined) this.liveLaser(owner, sender, body as Pt, end, at);
        return;
      }
      case 'annotate.text.draft': {
        const { screenOwnerId: owner, annotationId: id, text } = f.payload;
        if (!this.mayDraw(owner, sender)) { this.ignore('forbidden'); return; }
        const body = this.body('draft', text);
        if (body !== null && sender !== undefined) this.liveDraft(owner, id, sender, body as TextBody, at);
        return;
      }
      case 'annotate.shape.create':
      case 'annotate.shape.restore': {
        const { screenOwnerId: owner, annotationId: id, shape } = f.payload;
        let drawer = sender;
        if (f.type === 'annotate.shape.restore') {
          if (sender !== owner) { this.ignore('forbidden'); return; }
          drawer = f.payload.drawerId;
        } else if (!this.mayDraw(owner, sender)) { this.ignore('forbidden'); return; }
        if (drawer === undefined) { this.ignore('unattributed'); return; }
        const body = this.body('shape', shape);
        if (body === null) return;
        this.putShape({ owner, id, drawer, ...(body as ShapeBody) });
        if (sender !== undefined) this.endPreview(owner, sender);
        return;
      }
      case 'annotate.shape.move': {
        const { screenOwnerId: owner, annotationId: id, points } = f.payload;
        const item = this.shape(owner, id);
        if (item === undefined) { this.ignore('unknown'); return; }
        if (!mayEdit(sender, item)) { this.ignore('forbidden'); return; }
        const body = this.body('points', points);
        if (body !== null) this.setShapePoints(owner, id, body as Pt[]);
        return;
      }
      case 'annotate.shape.delete': {
        const { screenOwnerId: owner, annotationId: id } = f.payload;
        const item = this.shape(owner, id);
        if (item === undefined) { this.ignore('unknown'); return; }
        if (!mayEdit(sender, item)) { this.ignore('forbidden'); return; }
        this.remove(owner, id);
        return;
      }
      case 'annotate.shape.clear': {
        const owner = f.payload.screenOwnerId;
        if (f.payload.clearAll === true) {
          if (sender !== owner) { this.ignore('forbidden'); return; }
          this.removeWhere(owner, 'shape', () => true);
        } else if (sender !== undefined) {
          this.removeWhere(owner, 'shape', (it) => it.drawer === sender);
        }
        return;
      }
      case 'annotate.text.create':
      case 'annotate.text.restore': {
        const { screenOwnerId: owner, annotationId: id, text } = f.payload;
        let drawer = sender;
        if (f.type === 'annotate.text.restore') {
          if (sender !== owner) { this.ignore('forbidden'); return; }
          drawer = f.payload.drawerId;
        } else if (!this.mayDraw(owner, sender)) { this.ignore('forbidden'); return; }
        if (drawer === undefined) { this.ignore('unattributed'); return; }
        const body = this.body('text', text);
        if (body === null) return;
        this.putText({ owner, id, drawer, body: body as TextBody });
        return;
      }
      case 'annotate.text.update': {
        const { screenOwnerId: owner, annotationId: id, text } = f.payload;
        const item = this.text(owner, id);
        if (item === undefined) { this.ignore('unknown'); return; }
        if (!mayEdit(sender, item)) { this.ignore('forbidden'); return; }
        const body = this.body('text', text);
        if (body !== null) this.setTextBody(owner, id, body as TextBody);
        return;
      }
      case 'annotate.text.move': {
        const { screenOwnerId: owner, annotationId: id, pos } = f.payload;
        const item = this.text(owner, id);
        if (item === undefined) { this.ignore('unknown'); return; }
        if (!mayEdit(sender, item)) { this.ignore('forbidden'); return; }
        const body = this.body('point', pos) as Pt | null;
        if (body !== null) this.setTextBody(owner, id, { ...item.body, x: body.x, y: body.y });
        return;
      }
      case 'annotate.text.delete': {
        const { screenOwnerId: owner, annotationId: id } = f.payload;
        const item = this.text(owner, id);
        if (item === undefined) { this.ignore('unknown'); return; }
        if (sender !== undefined && !mayEdit(sender, item)) { this.ignore('forbidden'); return; }
        this.remove(owner, id);
        return;
      }
      case 'annotate.text.clear': {
        const owner = f.payload.screenOwnerId;
        if (sender !== owner) { this.ignore('forbidden'); return; }
        this.removeWhere(owner, 'text', () => true);
        return;
      }
    }
  }

  /** The hub accepted the frame, so a non-owner drawing while the owner has drawing off is a forgery or a stale relay. */
  private mayDraw(owner: string, sender: string | undefined): boolean {
    return sender !== undefined && (sender === owner || !this.disabled.has(owner));
  }

  /** The sanitised body of a field, or `null` (counted): sealed without a key, or against the rules. */
  private body(kind: 'stroke' | 'point' | 'points' | 'shape' | 'text' | 'draft', value: unknown): unknown {
    if (isSealedBody(value)) {
      // a wrapper that a codec did not open: this room has no key for it (or it is not a wrapper at all)
      if (isSealedShape(value)) this.unreadable++;
      this.ignore(isSealedShape(value) ? 'unreadable' : 'invalid');
      return null;
    }
    const clean = sanitizeAnnotationBody(kind, value);
    if (clean === null) this.ignore('invalid');
    return clean;
  }

  /** Counts a refusal; returns `undefined` so that a handler can `return this.ignore(...)`. */
  private ignore(reason: IgnoreReason): undefined {
    this.ignored[reason]++;
    return undefined;
  }

  // ---- replay --------------------------------------------------------------------------------------------------------

  /**
   * The state of the room as the hub keeps it (`room.joined`: join, resume or rebuild): replaces everything, the live layer too.
   * Entries that cannot be used (sealed without a key, against the rules, over the quotas, a repeated id) are left out one by one.
   */
  replay(state: AnnotationsState): void {
    this.batched(() => {
      for (const s of this.screens.values()) s.view = null;
      this.screens.clear();
      this.disabled.clear();
      this.unreadable = 0;
      for (const owner of state.disabled) this.disabled.add(owner);
      for (const e of state.shapes) {
        const body = this.body('shape', e.shape);
        if (body !== null) this.putShape({ owner: e.screenOwnerId, id: e.annotationId, drawer: e.drawerId, ...(body as ShapeBody) });
      }
      for (const e of state.texts) {
        const body = this.body('text', e.text);
        if (body !== null) this.putText({ owner: e.screenOwnerId, id: e.annotationId, drawer: e.drawerId, body: body as TextBody });
      }
      for (const owner of this.disabled) {
        this.screen(owner); // a screen with drawing off is part of the state (a stable view to read it from)
        this.touch(owner);
      }
      this.dirty = true;
      this.rearm();
    });
  }

  // ---- stored items (remote and local) ---------------------------------------------------------------------------------

  /** Stores a shape (a create or a restore, or the optimistic copy of a local one). The caller has checked who may. */
  putShape(item: Omit<ShapeItem, 'kind' | 'seq'>): PutResult {
    const s = this.screen(item.owner);
    if (this.has(item.owner, item.id)) {
      this.ignore('exists');
      return 'exists';
    }
    if (this.total('shapes') >= this.limits.shapes) {
      this.ignore('limit');
      return 'limit';
    }
    s.shapes.set(item.id, { kind: 'shape', ...item, points: item.points.map(copyPoint), seq: ++this.seq });
    this.touch(item.owner);
    return 'ok';
  }

  putText(item: Omit<TextItem, 'kind' | 'seq'>): PutResult {
    const s = this.screen(item.owner);
    if (this.has(item.owner, item.id)) {
      this.ignore('exists');
      return 'exists';
    }
    if (this.total('texts') >= this.limits.texts) {
      this.ignore('limit');
      return 'limit';
    }
    s.texts.set(item.id, { kind: 'text', ...item, body: { ...item.body }, seq: ++this.seq });
    s.drafts.delete(item.id); // the text is final: its draft has done its work
    this.touch(item.owner);
    return 'ok';
  }

  setShapePoints(owner: string, id: string, points: readonly Pt[]): boolean {
    const s = this.screens.get(owner);
    const cur = s?.shapes.get(id);
    if (s === undefined || cur === undefined) return false;
    s.shapes.set(id, { ...cur, points: points.map(copyPoint) });
    this.touch(owner);
    return true;
  }

  setTextBody(owner: string, id: string, body: TextBody): boolean {
    const s = this.screens.get(owner);
    const cur = s?.texts.get(id);
    if (s === undefined || cur === undefined) return false;
    s.texts.set(id, { ...cur, body: { ...body } });
    s.drafts.delete(id);
    this.touch(owner);
    return true;
  }

  /** Removes an annotation (shape or text); returns it. */
  remove(owner: string, id: string): StoredItem | undefined {
    const s = this.screens.get(owner);
    if (s === undefined) return undefined;
    const item = s.shapes.get(id) ?? s.texts.get(id);
    if (item === undefined) return undefined;
    s.shapes.delete(id);
    s.texts.delete(id);
    s.drafts.delete(id);
    this.touch(owner);
    return item;
  }

  /** Removes the shapes (or the texts) of a screen that match; returns them in storing order. */
  removeWhere(owner: string, kind: 'shape' | 'text', match: (item: StoredItem) => boolean): StoredItem[] {
    const s = this.screens.get(owner);
    if (s === undefined) return [];
    const gone: StoredItem[] = [];
    const map: Map<string, StoredItem> = kind === 'shape' ? s.shapes : s.texts;
    for (const [id, item] of map) {
      if (match(item)) {
        gone.push(item);
        map.delete(id);
      }
    }
    if (kind === 'text') for (const it of gone) s.drafts.delete(it.id);
    if (gone.length > 0) this.touch(owner);
    return gone;
  }

  setAllowed(owner: string, allowed: boolean): void {
    this.batched(() => {
      if (allowed) this.disabled.delete(owner);
      else this.disabled.add(owner);
      if (!allowed) this.closeLiveOfOthers(owner);
      this.screen(owner);
      this.touch(owner);
    });
  }

  /** Drawing was turned off: what the others had in flight ends now (their strokes stop growing, previews and drafts go). */
  private closeLiveOfOthers(owner: string): void {
    const s = this.screens.get(owner);
    if (s === undefined) return;
    const now = this.clock.now();
    s.strokes = s.strokes.flatMap((l) => {
      if (l.drawer === owner) return [l];
      if (l.tool === 'pen') return [];
      return [{ ...l, open: false, expiresAt: Math.min(l.expiresAt, now + VANISH_MS) }];
    });
    for (const [drawer] of s.lasers) if (drawer !== owner) s.lasers.delete(drawer);
    for (const [id, d] of s.drafts) if (d.drawer !== owner) s.drafts.delete(id);
    this.rearm();
  }

  // ---- ends of screens and peers --------------------------------------------------------------------------------------

  /** The owner stopped sharing (or left, or the screen changed): permissions, annotations and live layer of that screen are gone. */
  dropScreen(owner: string): void {
    this.batched(() => {
      const s = this.screens.get(owner);
      if (s !== undefined) {
        s.view = null;
        this.screens.delete(owner);
      }
      this.disabled.delete(owner);
      this.dirty = true;
      this.rearm();
    });
  }

  /**
   * A peer left. Its screen goes; its live strokes, laser and drafts on the other screens go with it (the hub sends the
   * `annotate.text.delete` of its texts itself; its shapes stay, as in the specification).
   */
  peerLeft(peerId: string): void {
    this.batched(() => {
      this.dropScreen(peerId);
      for (const [owner, s] of this.screens) {
        const before = s.strokes.length + s.lasers.size + s.drafts.size;
        s.strokes = s.strokes.filter((l) => l.drawer !== peerId);
        s.lasers.delete(peerId);
        for (const [id, d] of s.drafts) if (d.drawer === peerId) s.drafts.delete(id);
        if (s.strokes.length + s.lasers.size + s.drafts.size !== before) this.touch(owner);
      }
      this.rearm();
    });
  }

  // ---- the live layer ---------------------------------------------------------------------------------------------------

  /**
   * A segment of a stroke of `drawer`. Segments of one drawer join one polyline until `end`; the next segment after an `end`
   * starts another stroke. A pen stroke is the preview of the shape that follows; a vanishing stroke is the ink itself.
   */
  liveSegment(owner: string, drawer: string, body: StrokeBodyLike, end: boolean, at = this.clock.now()): void {
    this.batched(() => {
      const s = this.screen(owner);
      const open = s.strokes.findIndex((l) => l.drawer === drawer && l.open);
      const prev = open >= 0 ? s.strokes[open] : undefined;
      const tool = body.tool;
      // a segment of another tool closes the stroke in progress: it is a new stroke
      const joined = prev !== undefined && prev.tool === tool ? prev : undefined;
      if (joined === undefined && body.points.length === 0) return; // an end with nothing to end
      if (prev !== undefined && joined === undefined) s.strokes[open] = this.closed(prev, at);
      const points = [...(joined?.points ?? []), ...body.points.map(copyPoint)].slice(0, LIVE_POINTS_MAX);
      const next: LiveStroke = {
        key: joined?.key ?? ++this.strokeKey,
        owner,
        drawer,
        tool,
        color: body.color ?? joined?.color ?? DEFAULT_STROKE_COLOR,
        width: body.width !== undefined && body.width > 0 ? body.width : (joined?.width ?? DEFAULT_STROKE_WIDTH),
        points,
        open: !end && points.length < LIVE_POINTS_MAX,
        updatedAt: at,
        expiresAt: at + (tool === 'vanishing' ? VANISH_MS : STROKE_STALE_MS),
      };
      if (joined !== undefined) s.strokes[open] = next;
      else s.strokes.push(next);
      if (end && tool === 'pen') s.strokes = s.strokes.filter((l) => l.key !== next.key); // the shape follows
      while (s.strokes.length > LIVE_STROKES_MAX) s.strokes.shift();
      this.touch(owner);
      this.rearm();
    });
  }

  private closed(l: LiveStroke, at: number): LiveStroke {
    return { ...l, open: false, expiresAt: Math.min(l.expiresAt, at + (l.tool === 'vanishing' ? VANISH_MS : STROKE_STALE_MS)) };
  }

  /** The pen preview of `drawer` is over (its shape arrived, or the stroke was cancelled). Vanishing ink is not a preview: it stays. */
  endPreview(owner: string, drawer: string): void {
    const s = this.screens.get(owner);
    if (s === undefined) return;
    const left = s.strokes.filter((l) => !(l.drawer === drawer && l.tool === 'pen'));
    if (left.length !== s.strokes.length) {
      s.strokes = left;
      this.touch(owner);
      this.rearm();
    }
  }

  /** A laser dot of `drawer`; the trail keeps the dots of the last second. `end` lets the trail fade out. */
  liveLaser(owner: string, drawer: string, point: Pt, end: boolean, at = this.clock.now()): void {
    this.batched(() => {
      const s = this.screen(owner);
      const cur = s.lasers.get(drawer);
      const kept = (cur?.points ?? []).filter((d) => d.at + LASER_MS > at);
      const points: LaserDot[] = end && kept.length > 0 ? kept : [...kept, { x: point.x, y: point.y, at }].slice(-LASER_DOTS_MAX);
      s.lasers.set(drawer, { owner, drawer, points, expiresAt: Math.max(...points.map((d) => d.at)) + LASER_MS });
      this.touch(owner);
      this.rearm();
    });
  }

  liveDraft(owner: string, id: string, drawer: string, body: TextBody, at = this.clock.now()): void {
    this.batched(() => {
      const s = this.screen(owner);
      if (this.has(owner, id) && !(s.texts.get(id)?.drawer === drawer || drawer === owner)) return; // a draft over somebody else's text
      if (body.text === '') s.drafts.delete(id); // an emptied draft is a withdrawn one
      else {
        s.drafts.set(id, { owner, id, drawer, body: { ...body }, updatedAt: at, expiresAt: at + DRAFT_STALE_MS });
        while (s.drafts.size > DRAFTS_MAX) {
          const oldest = s.drafts.keys().next();
          if (oldest.done === true) break;
          s.drafts.delete(oldest.value);
        }
      }
      this.touch(owner);
      this.rearm();
    });
  }

  /** Removes the draft of `id` (the author stopped editing). */
  clearDraft(owner: string, id: string): void {
    const s = this.screens.get(owner);
    if (s?.drafts.delete(id) === true) {
      this.touch(owner);
      this.rearm();
    }
  }

  // ---- internals -------------------------------------------------------------------------------------------------------

  private screen(owner: string): Screen {
    let s = this.screens.get(owner);
    if (s === undefined) {
      s = newScreen();
      this.screens.set(owner, s);
    }
    return s;
  }

  private total(kind: 'shapes' | 'texts'): number {
    let n = 0;
    for (const s of this.screens.values()) n += s[kind].size;
    return n;
  }

  private touch(owner: string): void {
    const s = this.screens.get(owner);
    if (s !== undefined) {
      s.rev++;
      s.view = null;
    }
    this.dirty = true;
    if (this.batch === 0) this.flush();
  }

  /** Several changes, one notification. */
  private batched(fn: () => void): void {
    this.batch++;
    try {
      fn();
    } finally {
      this.batch--;
      if (this.batch === 0) this.flush();
    }
  }

  private flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    for (const l of [...this.listeners]) l();
  }

  // ---- expiry: one timer, on the injected clock --------------------------------------------------------------------------

  private earliest(): number {
    let first = Infinity;
    for (const s of this.screens.values()) {
      for (const l of s.strokes) first = Math.min(first, l.expiresAt);
      for (const l of s.lasers.values()) first = Math.min(first, l.expiresAt);
      for (const d of s.drafts.values()) first = Math.min(first, d.expiresAt);
    }
    return first;
  }

  private rearm(): void {
    if (this.disposed) return;
    const first = this.earliest();
    if (first === this.timerAt && this.timer !== null) return;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = first;
    if (first === Infinity) return;
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        this.timerAt = Infinity;
        this.expire();
      },
      Math.max(0, first - this.clock.now()),
    );
  }

  private expire(): void {
    if (this.disposed) return;
    this.batched(() => {
      const now = this.clock.now();
      for (const [owner, s] of this.screens) {
        const strokes = s.strokes.filter((l) => l.expiresAt > now);
        let changed = strokes.length !== s.strokes.length;
        s.strokes = strokes;
        for (const [d, l] of s.lasers) {
          if (l.expiresAt <= now) {
            s.lasers.delete(d);
            changed = true;
          }
        }
        for (const [id, d] of s.drafts) {
          if (d.expiresAt <= now) {
            s.drafts.delete(id);
            changed = true;
          }
        }
        if (changed) this.touch(owner);
      }
      this.rearm();
    });
  }

  /** Is a timer armed (a test seam: after `dispose` or once the live layer is empty it must not be). */
  get timerPending(): boolean {
    return this.timer !== null;
  }

  /** Removes the timer and the listeners; the model keeps answering reads but accepts nothing more. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
    this.screens.clear();
    this.disabled.clear();
  }
}

/** The members of a stroke segment the model reads (the validated `StrokeBody`). */
export interface StrokeBodyLike {
  readonly tool: 'pen' | 'vanishing';
  readonly points: readonly Pt[];
  readonly color?: string | undefined;
  readonly width?: number | undefined;
}

const copyPoint = (p: Pt): Pt => ({ x: p.x, y: p.y });

/** The owner of the screen and the drawer of an annotation may change or remove it; nobody else. */
function mayEdit(sender: string | undefined, item: StoredItem): boolean {
  return sender !== undefined && (sender === item.owner || sender === item.drawer);
}

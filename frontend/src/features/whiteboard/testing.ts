/**
 * Test doubles of the whiteboard (not shipped: nothing in the app imports this file). Fabric needs a real 2D canvas, which
 * happy-dom does not have, so the bridge, the tools and the controller are tested against a fake that models what they rely on:
 * a canvas with objects in stacking order, an active object or selection, events, groups, and `enlivenObjects` that resolves
 * type names without regard to case and rejects what it cannot build.
 */
import type { WbChange, WbEntry, WbPointerView, WbResult, WhiteboardApi } from '../../app/services';
import type { CanvasEvents, CanvasLike, FabricLike, FabricObjectLike, PointLike, RectLike } from './fabricTypes';

const INTERNAL = new Set(['canvas', 'selectable', 'evented', 'editable', 'hasControls', 'isEditing', 'type', 'members']);

export class FakeObject implements FabricObjectLike {
  [option: string]: unknown;
  selectable = true;
  evented = true;
  editable = true;
  hasControls = true;
  isEditing = false;
  members: FakeObject[] = [];

  constructor(
    readonly type: string,
    props: Record<string, unknown> = {},
  ) {
    Object.assign(this, { left: 0, top: 0, width: 0, height: 0, scaleX: 1, scaleY: 1 }, props);
    if (Array.isArray(props['objects'])) this.members = props['objects'] as FakeObject[];
  }

  set(props: Record<string, unknown>): this {
    Object.assign(this, props);
    return this;
  }

  toObject(): Record<string, unknown> {
    const out: Record<string, unknown> = { type: this.type, version: '6.9.1' };
    for (const [k, v] of Object.entries(this)) {
      if (INTERNAL.has(k) || typeof v === 'function') continue;
      out[k] = v;
    }
    if (this.members.length > 0) out['objects'] = this.members.map((m) => m.toObject());
    return out;
  }

  clone(): Promise<FabricObjectLike> {
    const copy = new FakeObject(this.type, JSON.parse(JSON.stringify(this.toObject())) as Record<string, unknown>);
    delete copy['version'];
    return Promise.resolve(copy);
  }

  setCoords(): void {
    // nothing to compute in the fake
  }

  getBoundingRect(): RectLike {
    return { left: Number(this['left']), top: Number(this['top']), width: Number(this['width']), height: Number(this['height']) };
  }

  getObjects(): FabricObjectLike[] {
    return this.members;
  }

  removeAll(): FabricObjectLike[] {
    const out = this.members;
    this.members = [];
    return out;
  }

  enterEditing(): void {
    this.isEditing = true;
  }

  exitEditing(): void {
    this.isEditing = false;
  }

  selectAll(): void {
    // nothing
  }
}

type Handler = (event: never) => void;

export class FakeCanvas implements CanvasLike {
  objects: FabricObjectLike[] = [];
  active: FabricObjectLike | undefined;
  backgroundColor: string | undefined;
  isDrawingMode = false;
  selection = true;
  defaultCursor = 'default';
  hoverCursor = 'move';
  freeDrawingBrush: { color: string; width: number; decimate?: number } | undefined;
  renders = 0;
  disposed = false;
  dimensions: { width: number; height: number } | null = null;
  zoom = 1;
  private readonly handlers = new Map<string, Set<Handler>>();

  constructor(
    readonly element: HTMLCanvasElement,
    readonly options: Record<string, unknown> = {},
  ) {}

  on<K extends keyof CanvasEvents>(name: K, handler: (event: CanvasEvents[K]) => void): () => void {
    const set = this.handlers.get(name) ?? new Set<Handler>();
    this.handlers.set(name, set);
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  /** Test helper: fires an event the way Fabric would. */
  fire<K extends keyof CanvasEvents>(name: K, event: CanvasEvents[K]): void {
    for (const h of [...(this.handlers.get(name) ?? [])]) (h as (e: CanvasEvents[K]) => void)(event);
  }

  listenerCount(): number {
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }

  add(...objects: FabricObjectLike[]): number {
    for (const o of objects) if (!this.objects.includes(o)) this.objects.push(o);
    return this.objects.length;
  }

  remove(...objects: FabricObjectLike[]): FabricObjectLike[] {
    for (const o of objects) {
      this.objects = this.objects.filter((x) => x !== o);
      if (this.active === o) this.active = undefined;
    }
    return objects;
  }

  insertAt(index: number, ...objects: FabricObjectLike[]): number {
    this.objects = this.objects.filter((x) => !objects.includes(x));
    this.objects.splice(index, 0, ...objects);
    return this.objects.length;
  }

  moveObjectTo(object: FabricObjectLike, index: number): boolean {
    this.objects = this.objects.filter((x) => x !== object);
    this.objects.splice(index, 0, object);
    return true;
  }

  getObjects(): FabricObjectLike[] {
    return [...this.objects];
  }

  getActiveObject(): FabricObjectLike | undefined {
    return this.active;
  }

  getActiveObjects(): FabricObjectLike[] {
    if (!this.active) return [];
    return this.active.type.toLowerCase() === 'activeselection' ? [...(this.active.getObjects?.() ?? [])] : [this.active];
  }

  setActiveObject(object: FabricObjectLike): boolean {
    this.active = object;
    this.fire('selection:created', {});
    return true;
  }

  discardActiveObject(): boolean {
    if (!this.active) return false;
    this.active = undefined;
    this.fire('selection:cleared', {});
    return true;
  }

  requestRenderAll(): void {
    this.renders++;
  }

  setDimensions(dimensions: { width: number; height: number }): void {
    this.dimensions = dimensions;
  }

  setZoom(zoom: number): void {
    this.zoom = zoom;
  }

  toCanvasElement(): HTMLCanvasElement {
    return { toBlob: (cb: (b: Blob | null) => void) => { cb(new Blob(['png'], { type: 'image/png' })); } } as unknown as HTMLCanvasElement;
  }

  dispose(): Promise<boolean> {
    this.disposed = true;
    this.handlers.clear();
    return Promise.resolve(true);
  }
}

const KNOWN = ['rect', 'ellipse', 'circle', 'triangle', 'polygon', 'line', 'path', 'i-text', 'itext', 'textbox', 'text', 'image', 'group', 'activeselection'];

export interface FakeFabric extends FabricLike {
  canvases: FakeCanvas[];
  /** Addresses `FabricImage.fromURL` was asked for. */
  loaded: string[];
}

function ctorOf(type: string) {
  return class extends FakeObject {
    constructor(options: Record<string, unknown> = {}) {
      super(type, options);
    }
  };
}

/** A Fabric that builds the fakes above. `enlivenObjects` fails for an object with `__fail` or an unknown type. */
export function createFakeFabric(): FakeFabric {
  const canvases: FakeCanvas[] = [];
  const loaded: string[] = [];
  const enliven = (raw: Record<string, unknown>): FakeObject => {
    const type = typeof raw['type'] === 'string' ? raw['type'] : '';
    if (raw['__fail'] === true || !KNOWN.includes(type.toLowerCase())) throw new Error(`cannot enliven ${type}`);
    const { objects, ...rest } = raw;
    const members = Array.isArray(objects) ? (objects as Record<string, unknown>[]).map(enliven) : [];
    const object = new FakeObject(type.toLowerCase() === 'itext' ? 'i-text' : type.toLowerCase(), rest);
    object.members = members;
    return object;
  };
  const fabric = {
    canvases,
    loaded,
    Canvas: class extends FakeCanvas {
      constructor(element: HTMLCanvasElement, options?: Record<string, unknown>) {
        super(element, options);
        canvases.push(this);
      }
    },
    PencilBrush: class {
      color = '';
      width = 1;
      decimate = 0;
      constructor(readonly canvas: CanvasLike) {}
    },
    Rect: ctorOf('rect'),
    Ellipse: ctorOf('ellipse'),
    Triangle: ctorOf('triangle'),
    Polygon: class extends FakeObject {
      constructor(points: PointLike[], options: Record<string, unknown> = {}) {
        super('polygon', { ...options, points });
      }
    },
    Line: class extends FakeObject {
      constructor(points: [number, number, number, number], options: Record<string, unknown> = {}) {
        super('line', { ...options, x1: points[0], y1: points[1], x2: points[2], y2: points[3] });
      }
    },
    Path: class extends FakeObject {
      constructor(path: string, options: Record<string, unknown> = {}) {
        super('path', { ...options, path });
      }
    },
    IText: class extends FakeObject {
      constructor(text: string, options: Record<string, unknown> = {}) {
        super('i-text', { ...options, text });
      }
    },
    Textbox: class extends FakeObject {
      constructor(text: string, options: Record<string, unknown> = {}) {
        super('textbox', { ...options, text });
      }
    },
    ActiveSelection: class extends FakeObject {
      constructor(objects: FabricObjectLike[], options: Record<string, unknown> = {}) {
        super('activeSelection', options);
        this.members = objects as FakeObject[];
      }
    },
    Group: class extends FakeObject {
      constructor(objects: FabricObjectLike[], options: Record<string, unknown> = {}) {
        super('group', options);
        this.members = objects as FakeObject[];
      }
    },
    FabricImage: {
      fromURL: (url: string): Promise<FabricObjectLike> => {
        loaded.push(url);
        return url.includes('fail') ? Promise.reject(new Error('load failed')) : Promise.resolve(new FakeObject('image', { src: url, width: 400, height: 200 }));
      },
    },
    util: { enlivenObjects: (objects: Record<string, unknown>[]): Promise<FabricObjectLike[]> => new Promise((resolve, reject) => { try { resolve(objects.map(enliven)); } catch (e) { reject(e instanceof Error ? e : new Error('enliven')); } }) },
  };
  return fabric;
}

// ---- the board model --------------------------------------------------------------------------------------------------

export interface FakeApiCalls {
  upserts: { id: string; object: Record<string, unknown> }[];
  removes: string[];
  actions: unknown[];
  pointers: { x: number; y: number; active: boolean }[];
  begun: string[];
  ended: { id: string; commit: boolean }[];
  snapshots: number;
}

/**
 * A `WhiteboardApi` with the semantics the bridge depends on (the real one is `WhiteboardSync` + `WhiteboardModel`, tested in
 * `core/collab/whiteboard`): entries in paint order, a local edit shown at once (`local: true`), a refused edit rolled back with a
 * non-local change, remote changes pushed by `remote()`.
 */
export class FakeWhiteboardApi implements WhiteboardApi {
  readonly active = true;
  readonly calls: FakeApiCalls = { upserts: [], removes: [], actions: [], pointers: [], begun: [], ended: [], snapshots: 0 };
  /** Results for the next commands (first in, first out); an empty queue means success. */
  results: WbResult[] = [];
  private readonly entries = new Map<string, WbEntry>();
  private order: string[] = [];
  private cache: readonly (readonly [string, WbEntry])[] | null = null;
  private readonly listeners = new Set<(change: WbChange) => void>();
  private version = 0;
  private idCounter = 0;
  private pointerList: readonly WbPointerView[] = [];
  private readonly pointerListeners = new Set<() => void>();

  readonly pointers = {
    subscribe: (listener: () => void): (() => void) => {
      this.pointerListeners.add(listener);
      return () => {
        this.pointerListeners.delete(listener);
      };
    },
    getSnapshot: (): readonly WbPointerView[] => this.pointerList,
  };

  newObjectId(): string {
    return `obj-${String(++this.idCounter)}`;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  entry(id: string): WbEntry | undefined {
    return this.entries.get(id);
  }

  ordered(): readonly (readonly [string, WbEntry])[] {
    this.cache ??= this.order.map((id) => [id, this.entries.get(id) as WbEntry] as const);
    return this.cache;
  }

  subscribe(listener: (change: WbChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(change: WbChange): void {
    this.cache = null;
    for (const l of [...this.listeners]) l(change);
  }

  private next(): WbResult {
    return this.results.shift() ?? { ok: true, version: ++this.version };
  }

  /** Puts an entry in the model as the hub would announce it: `remote: false` stores it without announcing (a snapshot). */
  seed(id: string, body: Record<string, unknown> | null, over: Partial<WbEntry> = {}, announce: 'upsert' | 'none' = 'none'): WbEntry {
    const existing = this.entries.get(id);
    const entry: WbEntry = { version: ++this.version, z: existing?.z ?? this.order.length, body: body === null ? null : structuredClone(body), opaque: body === null ? 'sealed' : null, authorId: 'peer-b', authorName: 'Bea', ...over };
    this.entries.set(id, entry);
    if (!this.order.includes(id)) this.order.push(id);
    this.cache = null;
    if (announce === 'upsert') this.emit({ kind: 'upsert', id, entry, local: false });
    return entry;
  }

  /** A remote edit of `id`: stored and announced. */
  remoteUpsert(id: string, body: Record<string, unknown>, over: Partial<WbEntry> = {}): void {
    this.seed(id, body, over, 'upsert');
  }

  remoteRemove(id: string): void {
    this.entries.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.emit({ kind: 'remove', id, local: false });
  }

  emitChange(change: WbChange): void {
    this.emit(change);
  }

  setPointers(list: readonly WbPointerView[]): void {
    this.pointerList = list;
    for (const l of [...this.pointerListeners]) l();
  }

  upsert(id: string, object: unknown): Promise<WbResult> {
    const raw = JSON.parse(JSON.stringify(object)) as Record<string, unknown>;
    this.calls.upserts.push({ id, object: raw });
    const result = this.next();
    if (result.ok) {
      const existing = this.entries.get(id);
      const entry: WbEntry = { version: result.version, z: existing?.z ?? this.order.length, body: raw, opaque: null, authorId: 'self', authorName: 'Ada' };
      this.entries.set(id, entry);
      if (!this.order.includes(id)) this.order.push(id);
      this.emit({ kind: 'upsert', id, entry, local: true });
    } else {
      const existing = this.entries.get(id);
      if (existing) this.emit({ kind: 'upsert', id, entry: existing, local: false });
      else this.emit({ kind: 'remove', id, local: false });
    }
    return Promise.resolve(result);
  }

  remove(id: string): Promise<WbResult> {
    this.calls.removes.push(id);
    const result = this.next();
    if (result.ok) {
      this.entries.delete(id);
      this.order = this.order.filter((x) => x !== id);
      this.emit({ kind: 'remove', id, local: true });
    }
    return Promise.resolve(result);
  }

  action(action: unknown): Promise<WbResult> {
    this.calls.actions.push(action);
    return Promise.resolve(this.next());
  }

  pointer(x: number, y: number, active: boolean): void {
    this.calls.pointers.push({ x, y, active });
  }

  beginEdit(id: string): void {
    this.calls.begun.push(id);
  }

  endEdit(id: string, commit: boolean): void {
    this.calls.ended.push({ id, commit });
  }

  requestSnapshot(): void {
    this.calls.snapshots++;
  }
}

/** Lets pending promise callbacks run (microtasks only: no timers, no real time). */
export async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** Pointer event info for the canvas events. */
export const pointerAt = (x: number, y: number, extra: { shiftKey?: boolean; target?: FabricObjectLike } = {}) => ({
  e: { shiftKey: extra.shiftKey === true },
  scenePoint: { x, y },
  ...(extra.target ? { target: extra.target } : {}),
});

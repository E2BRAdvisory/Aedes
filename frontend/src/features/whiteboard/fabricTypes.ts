/**
 * The part of Fabric 7 that the whiteboard uses, as structural types. The bridge, the tools and the controller are written
 * against these types and receive the `fabric` module (`FabricLike`) from the caller: the real one comes from the lazy
 * `import('fabric')` (`loadFabric.ts`, the only place that names the package), the tests pass a fake (`testing.ts`) because
 * Fabric needs a real 2D canvas. The cast from the real module to `FabricLike` is made once, in `loadFabric.ts`.
 */

export interface PointLike {
  readonly x: number;
  readonly y: number;
}

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** A Fabric object (any class). Properties are read and written by name: Fabric objects are bags of options. */
export interface FabricObjectLike {
  readonly type: string;
  selectable?: boolean;
  evented?: boolean;
  editable?: boolean;
  hasControls?: boolean;
  isEditing?: boolean;
  text?: string;
  set(props: Record<string, unknown>): unknown;
  toObject(propertiesToInclude?: string[]): Record<string, unknown>;
  clone(): Promise<FabricObjectLike>;
  setCoords(): void;
  getBoundingRect(): RectLike;
  /** Groups and active selections. */
  getObjects?(): FabricObjectLike[];
  /** Groups: removes the members and returns them with the group's transform applied (they keep their place on the board). */
  removeAll?(): FabricObjectLike[];
  /** Text objects. */
  enterEditing?(): void;
  exitEditing?(): void;
  selectAll?(): void;
  /** Free-form access to option values (`fill`, `stroke`, ...). */
  [option: string]: unknown;
}

/** The pointer events of the canvas (`mouse:down`, `mouse:move`, `mouse:up`). */
export interface PointerInfo {
  readonly e: { readonly shiftKey?: boolean; readonly buttons?: number; readonly altKey?: boolean };
  readonly target?: FabricObjectLike | undefined;
  /** Position in board coordinates (zoom applied back). */
  readonly scenePoint: PointLike;
}

export interface CanvasEvents {
  'mouse:down': PointerInfo;
  'mouse:move': PointerInfo;
  'mouse:up': PointerInfo;
  'mouse:over': { readonly target?: FabricObjectLike | undefined };
  'mouse:out': { readonly target?: FabricObjectLike | undefined };
  'object:moving': { readonly target: FabricObjectLike };
  'object:scaling': { readonly target: FabricObjectLike };
  'object:rotating': { readonly target: FabricObjectLike };
  'object:skewing': { readonly target: FabricObjectLike };
  'object:modified': { readonly target: FabricObjectLike };
  'path:created': { readonly path: FabricObjectLike };
  'text:editing:entered': { readonly target: FabricObjectLike };
  'text:editing:exited': { readonly target: FabricObjectLike };
  'selection:created': Record<string, unknown>;
  'selection:updated': Record<string, unknown>;
  'selection:cleared': Record<string, unknown>;
}

export interface BrushLike {
  color: string;
  width: number;
  /** Point decimation of a stroke (larger = fewer points). */
  decimate?: number;
}

export interface CanvasLike {
  /** Registers a handler; returns the function that removes it. */
  on<K extends keyof CanvasEvents>(name: K, handler: (event: CanvasEvents[K]) => void): () => void;
  add(...objects: FabricObjectLike[]): number;
  remove(...objects: FabricObjectLike[]): FabricObjectLike[];
  insertAt(index: number, ...objects: FabricObjectLike[]): number;
  moveObjectTo(object: FabricObjectLike, index: number): boolean;
  getObjects(): FabricObjectLike[];
  getActiveObject(): FabricObjectLike | undefined;
  getActiveObjects(): FabricObjectLike[];
  setActiveObject(object: FabricObjectLike): boolean;
  discardActiveObject(): boolean;
  requestRenderAll(): void;
  setDimensions(dimensions: { width: number; height: number }): void;
  setZoom(zoom: number): void;
  /** Board colour (a hex string) painted behind the objects. */
  backgroundColor: string | undefined;
  isDrawingMode: boolean;
  selection: boolean;
  defaultCursor: string;
  hoverCursor: string;
  freeDrawingBrush: BrushLike | undefined;
  /** The whole board at `multiplier` x its logical size, as a canvas element (for the PNG export). */
  toCanvasElement(multiplier?: number): HTMLCanvasElement;
  /** Frees the canvas (asynchronous in Fabric 6 and 7). */
  dispose(): Promise<unknown>;
}

type Ctor<T, A extends unknown[] = [Record<string, unknown>?]> = new (...args: A) => T;

/** The classes and helpers of the `fabric` module that the whiteboard calls. */
export interface FabricLike {
  Canvas: new (element: HTMLCanvasElement, options?: Record<string, unknown>) => CanvasLike;
  PencilBrush: new (canvas: CanvasLike) => BrushLike;
  Rect: Ctor<FabricObjectLike>;
  Ellipse: Ctor<FabricObjectLike>;
  Triangle: Ctor<FabricObjectLike>;
  Polygon: new (points: PointLike[], options?: Record<string, unknown>) => FabricObjectLike;
  Line: new (points: [number, number, number, number], options?: Record<string, unknown>) => FabricObjectLike;
  Path: new (path: string, options?: Record<string, unknown>) => FabricObjectLike;
  IText: new (text: string, options?: Record<string, unknown>) => FabricObjectLike;
  Textbox: new (text: string, options?: Record<string, unknown>) => FabricObjectLike;
  ActiveSelection: new (objects: FabricObjectLike[], options?: Record<string, unknown>) => FabricObjectLike;
  Group: new (objects: FabricObjectLike[], options?: Record<string, unknown>) => FabricObjectLike;
  FabricImage: {
    fromURL(url: string, loadOptions?: Record<string, unknown>, imageOptions?: Record<string, unknown>): Promise<FabricObjectLike>;
  };
  util: {
    /** Builds Fabric objects from plain objects (what `toObject()` gave). Rejects when one cannot be built. */
    enlivenObjects(objects: Record<string, unknown>[]): Promise<FabricObjectLike[]>;
  };
}

/** A type name compared the way Fabric 6 does not: the wire carries lower case, the class names are capitalised. */
export const typeIs = (object: FabricObjectLike, name: string): boolean => object.type.toLowerCase() === name.toLowerCase();

export const isActiveSelection = (object: FabricObjectLike | undefined): boolean => object !== undefined && typeIs(object, 'activeSelection');
export const isGroup = (object: FabricObjectLike | undefined): boolean => object !== undefined && typeIs(object, 'group');
export const isTextObject = (object: FabricObjectLike): boolean => ['i-text', 'itext', 'textbox', 'text'].includes(object.type.toLowerCase());

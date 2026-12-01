/**
 * The board's canvas as one object that the React layer drives (P5-T06): it owns the Fabric canvas, the bridge to the model,
 * the tools, the personal history and the settings of the toolbar, and exposes them as commands plus a small state snapshot
 * (`useSyncExternalStore`). No React in here; Fabric arrives as a parameter (`FabricLike`), the model through `WhiteboardApi`.
 *
 * Read-only (`setReadOnly`): a locked board for a guest. Every tool is off, nothing is selectable, and every command that
 * would change the board returns `false` without doing anything: the toolbar, the keyboard and a drop all end up here, so one
 * switch covers them. (The hub refuses the edits of a guest anyway, `wb.locked`; this is what the UI does about it.)
 */
import type { WhiteboardApi } from '../../app/services';
import { isSafeWhiteboardImageUrl } from '../../app/services';
import { WhiteboardBridge, type BridgeNotice } from './bridge';
import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  DEFAULT_BOARD_BG,
  DEFAULT_STYLE,
  FONT_SIZES,
  MAX_SCALE,
  MIN_SCALE,
  NOTE_COLORS,
  STROKE_WIDTHS,
  isHexColor,
  type ToolId,
  type ToolStyle,
} from './constants';
import { isActiveSelection, isGroup, isTextObject, typeIs, type CanvasLike, type FabricLike, type FabricObjectLike } from './fabricTypes';
import { PersonalHistory } from './history';
import type { ImageRefusal, ImageService } from './images';
import { createTools, type Tool } from './tools';

export type Selection = 'none' | 'one' | 'many' | 'group';

export interface HoverLabel {
  readonly text: string;
  /** Position of the top-left corner of the object, in canvas CSS pixels. */
  readonly left: number;
  readonly top: number;
}

export interface ControllerState {
  readonly tool: ToolId;
  readonly style: ToolStyle;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly selection: Selection;
  readonly readOnly: boolean;
  /** Display scale of the board (1 = logical size). */
  readonly scale: number;
  readonly hover: HoverLabel | null;
}

export type ImportFailure = ImageRefusal | 'locked' | 'url' | 'load_failed';
export type ImportOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: ImportFailure };

export type ControllerNotice = BridgeNotice;

const ALWAYS = (): boolean => true;

export interface ControllerOptions {
  readonly canvasElement: HTMLCanvasElement;
  readonly fabric: FabricLike;
  readonly api: WhiteboardApi;
  readonly images: ImageService;
  notify: (notice: ControllerNotice) => void;
  readonly readOnly?: boolean;
  /** Test seam: timers (a vanishing stroke fades on them). */
  readonly timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** Test seam: the 2D context is not needed by the controller, only by Fabric. */
  readonly backgroundColor?: string | null;
}

const CLOSED_SHAPES = ['rect', 'ellipse', 'circle', 'triangle', 'polygon'];

/** What a colour or size choice changes on one object (`null` = this choice does not apply to it). */
function patchFor(object: FabricObjectLike, change: Partial<ToolStyle>): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  const text = isTextObject(object);
  if (change.stroke !== undefined) patch[text ? 'fill' : 'stroke'] = change.stroke;
  if (change.fill !== undefined) {
    if (text) {
      if (typeof object['backgroundColor'] === 'string' && object['backgroundColor'] !== '' && change.fill !== null) patch['backgroundColor'] = change.fill;
    } else if (CLOSED_SHAPES.some((t) => typeIs(object, t))) patch['fill'] = change.fill ?? 'transparent';
  }
  if (change.size !== undefined) {
    if (text) patch['fontSize'] = FONT_SIZES[change.size] ?? 32;
    else if (!typeIs(object, 'image')) patch['strokeWidth'] = STROKE_WIDTHS[change.size] ?? 5;
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

export class WhiteboardController {
  private readonly canvas: CanvasLike;
  private readonly bridge: WhiteboardBridge;
  private readonly history = new PersonalHistory();
  private readonly tools: Record<ToolId, Tool> = createTools();
  private readonly timerHandles = new Set<unknown>();
  private readonly listeners = new Set<() => void>();
  private readonly offs: (() => void)[] = [];
  private readonly timers: NonNullable<ControllerOptions['timers']>;
  private state: ControllerState;
  private disposed = false;

  constructor(private readonly o: ControllerOptions) {
    this.timers = o.timers ?? { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => { globalThis.clearTimeout(h as number); } };
    const canvas = new o.fabric.Canvas(o.canvasElement, {
      width: BOARD_WIDTH,
      height: BOARD_HEIGHT,
      selection: true,
      preserveObjectStacking: true,
      stopContextMenu: true,
      fireRightClick: false,
    });
    this.canvas = canvas;
    canvas.backgroundColor = o.backgroundColor ?? DEFAULT_BOARD_BG;
    this.bridge = new WhiteboardBridge({ canvas, fabric: o.fabric, api: o.api, history: this.history, notify: (n) => { if (!this.disposed) o.notify(n); } });
    this.state = { tool: 'select', style: DEFAULT_STYLE, canUndo: false, canRedo: false, selection: 'none', readOnly: o.readOnly === true, scale: 1, hover: null };
    this.offs.push(this.history.subscribe(() => { this.patch({ canUndo: this.history.canUndo, canRedo: this.history.canRedo }); }));
    for (const name of ['selection:created', 'selection:updated', 'selection:cleared'] as const) {
      this.offs.push(canvas.on(name, () => { this.patch({ selection: this.selectionKind() }); }));
    }
    this.offs.push(canvas.on('mouse:move', ({ scenePoint }) => { this.o.api.pointer(scenePoint.x, scenePoint.y, true); }));
    this.offs.push(canvas.on('mouse:over', ({ target }) => { this.showHover(target); }));
    this.offs.push(canvas.on('mouse:out', () => { this.patch({ hover: null }); }));
    this.offs.push(canvas.on('mouse:down', () => { this.patch({ hover: null }); }));
    this.bridge.start();
    this.activate('select');
    if (o.readOnly === true) this.bridge.setInteraction('locked');
  }

  // ---- state --------------------------------------------------------------------------------------------------------

  getState = (): ControllerState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private patch(change: Partial<ControllerState>): void {
    if (this.disposed) return;
    const next = { ...this.state, ...change };
    if ((Object.keys(change) as (keyof ControllerState)[]).every((k) => Object.is(this.state[k], next[k]))) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  private selectionKind(): Selection {
    const active = this.canvas.getActiveObject();
    if (!active) return 'none';
    if (isActiveSelection(active)) return 'many';
    return isGroup(active) ? 'group' : 'one';
  }

  private showHover(target: FabricObjectLike | undefined): void {
    if (!target || !this.bridge.isBoardObject(target)) return;
    const author = this.bridge.authorOf(target);
    if (!author || author.name === '') return;
    const box = target.getBoundingRect();
    this.patch({ hover: { text: author.name, left: box.left, top: box.top } });
  }

  // ---- tools and style ----------------------------------------------------------------------------------------------

  private toolContext() {
    return {
      canvas: this.canvas,
      fabric: this.o.fabric,
      bridge: this.bridge,
      style: () => this.state.style,
      after: (ms: number, fn: () => void) => {
        const handle = this.timers.setTimeout(() => {
          this.timerHandles.delete(handle);
          if (!this.disposed) fn();
        }, ms);
        this.timerHandles.add(handle);
      },
    };
  }

  private activate(id: ToolId): void {
    for (const tool of Object.values(this.tools)) tool.deactivate();
    const tool = this.tools[id];
    this.bridge.setInteraction(tool.interaction);
    tool.activate(this.toolContext());
  }

  setTool(id: ToolId): boolean {
    if (this.disposed || this.state.readOnly) return false;
    let style = this.state.style;
    // a sticky note's colour is a pastel: it must not stay as the fill of the next rectangle
    if (this.state.tool === 'note' && id !== 'note' && style.fill !== null && NOTE_COLORS.includes(style.fill)) style = { ...style, fill: null };
    this.patch({ tool: id, style });
    this.activate(id);
    return true;
  }

  /** Sets colours or size; with objects selected the choice is applied to them too (and sent). */
  setStyle(change: Partial<ToolStyle>): void {
    if (this.disposed) return;
    const checked: { -readonly [K in keyof ToolStyle]?: ToolStyle[K] } = {};
    if (change.stroke !== undefined && isHexColor(change.stroke)) checked.stroke = change.stroke;
    if (change.fill !== undefined && (change.fill === null || isHexColor(change.fill))) checked.fill = change.fill;
    if (change.size !== undefined) checked.size = change.size;
    this.patch({ style: { ...this.state.style, ...checked } });
    this.tools[this.state.tool].styleChanged?.();
    if (!this.state.readOnly) void this.bridge.restyle(this.bridge.selected(), (object) => patchFor(object, checked));
  }

  // ---- read-only ----------------------------------------------------------------------------------------------------

  setReadOnly(readOnly: boolean): void {
    if (this.disposed || readOnly === this.state.readOnly) return;
    this.patch({ readOnly });
    for (const tool of Object.values(this.tools)) tool.deactivate();
    if (readOnly) {
      this.bridge.setInteraction('locked');
      this.patch({ tool: 'select', hover: null });
    } else {
      this.activate('select');
    }
  }

  // ---- commands -----------------------------------------------------------------------------------------------------

  /** Whether a command that changes the board may run now. */
  private canEdit(): boolean {
    return !this.disposed && !this.state.readOnly;
  }

  async undo(): Promise<boolean> {
    return this.canEdit() ? this.bridge.undo() : false;
  }

  async redo(): Promise<boolean> {
    return this.canEdit() ? this.bridge.redo() : false;
  }

  async group(): Promise<boolean> {
    return this.canEdit() ? this.bridge.group() : false;
  }

  async ungroup(): Promise<boolean> {
    return this.canEdit() ? this.bridge.ungroup() : false;
  }

  async clone(): Promise<boolean> {
    return this.canEdit() ? this.bridge.clone() : false;
  }

  async deleteSelected(): Promise<boolean> {
    if (!this.canEdit()) return false;
    const objects = this.bridge.selected();
    if (objects.length === 0) return false;
    await this.bridge.removeObjects(objects);
    return true;
  }

  /** Escape: leaves text editing or drops the selection, and returns to the selection tool. */
  escape(): void {
    if (this.disposed || this.state.readOnly) return;
    const active = this.canvas.getActiveObject();
    if (active?.isEditing === true) active.exitEditing?.();
    this.canvas.discardActiveObject();
    this.canvas.requestRenderAll();
    if (this.state.tool !== 'select') this.setTool('select');
  }

  /** The background colour of the board (what `wb.action bgcolor` or the snapshot says). */
  setBackground(color: string | null): void {
    if (this.disposed) return;
    this.canvas.backgroundColor = color !== null && isHexColor(color) ? color : DEFAULT_BOARD_BG;
    this.canvas.requestRenderAll();
  }

  /** Fits the canvas into a box (CSS pixels): scale keeps the aspect ratio of the logical board. Returns the scale. */
  fit(width: number, height: number): number {
    if (this.disposed || !(width > 0) || !(height > 0)) return this.state.scale;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(width / BOARD_WIDTH, height / BOARD_HEIGHT)));
    this.canvas.setDimensions({ width: Math.round(BOARD_WIDTH * scale), height: Math.round(BOARD_HEIGHT * scale) });
    this.canvas.setZoom(scale);
    this.patch({ scale, hover: null });
    return scale;
  }

  /** The local pointer left the canvas. */
  pointerLeft(): void {
    this.o.api.pointer(0, 0, false);
    this.patch({ hover: null });
  }

  // ---- images -------------------------------------------------------------------------------------------------------

  async addImageFile(file: Blob, isCurrent: () => boolean = ALWAYS): Promise<ImportOutcome> {
    if (!this.canEdit()) return { ok: false, reason: 'locked' };
    const r = await this.o.images.importFile(file);
    return r.ok ? this.placeImage(r.src, isCurrent) : { ok: false, reason: r.reason };
  }

  /** An image by address: `https` with a public host (the rule of the hub, applied here too) or a `data:` image. */
  async addImageUrl(url: string, isCurrent: () => boolean = ALWAYS): Promise<ImportOutcome> {
    if (!this.canEdit()) return { ok: false, reason: 'locked' };
    const text = url.trim();
    if (text.startsWith('data:')) {
      const r = await this.o.images.fitDataUrl(text);
      return r.ok ? this.placeImage(r.src, isCurrent) : { ok: false, reason: r.reason };
    }
    if (!isSafeWhiteboardImageUrl(text)) return { ok: false, reason: 'url' };
    return this.placeImage(text, isCurrent);
  }

  /** A rasterised PDF page (already a data URL of ours). */
  async addImageData(src: string, isCurrent: () => boolean = ALWAYS): Promise<ImportOutcome> {
    if (!this.canEdit()) return { ok: false, reason: 'locked' };
    const r = await this.o.images.fitDataUrl(src);
    return r.ok ? this.placeImage(r.src, isCurrent) : { ok: false, reason: r.reason };
  }

  /** `isCurrent` is asked once the image has loaded: an import whose dialog was closed meanwhile adds nothing (the result is then ignored by the dialog). */
  private async placeImage(src: string, isCurrent: () => boolean): Promise<ImportOutcome> {
    let image: FabricObjectLike;
    try {
      image = await this.o.fabric.FabricImage.fromURL(src, { crossOrigin: 'anonymous' });
    } catch {
      return { ok: false, reason: 'load_failed' };
    }
    if (this.disposed || !isCurrent()) return { ok: false, reason: 'load_failed' };
    const width = typeof image['width'] === 'number' ? image['width'] : 0;
    const height = typeof image['height'] === 'number' ? image['height'] : 0;
    if (width < 1 || height < 1) return { ok: false, reason: 'load_failed' };
    const scale = Math.min(1, (BOARD_WIDTH * 0.6) / width, (BOARD_HEIGHT * 0.8) / height);
    image.set({ scaleX: scale, scaleY: scale, left: (BOARD_WIDTH - width * scale) / 2, top: (BOARD_HEIGHT - height * scale) / 2 });
    image.setCoords();
    await this.bridge.addNew(image);
    return { ok: true };
  }

  // ---- export -------------------------------------------------------------------------------------------------------

  /** The whole board as a PNG at its logical size; `null` when the canvas cannot be read (a cross-origin image taints it). */
  exportPng(): Promise<Blob | null> {
    return new Promise((resolve) => {
      try {
        this.canvas.discardActiveObject();
        const element = this.canvas.toCanvasElement(1 / this.state.scale);
        element.toBlob((blob) => { resolve(blob); }, 'image/png');
      } catch {
        resolve(null);
      }
    });
  }

  // ---- teardown -----------------------------------------------------------------------------------------------------

  /** Releases the canvas, the listeners, the timers and the subscription to the model; idempotent. */
  dispose(): void {
    if (this.disposed) return;
    for (const tool of Object.values(this.tools)) tool.deactivate();
    this.disposed = true;
    this.bridge.dispose();
    this.o.api.pointer(0, 0, false);
    for (const off of this.offs.splice(0)) off();
    for (const h of this.timerHandles) this.timers.clearTimeout(h);
    this.timerHandles.clear();
    this.history.clear();
    this.listeners.clear();
    void this.canvas.dispose().catch(() => undefined);
  }

  /** Test seam: the bridge. */
  get boardBridge(): WhiteboardBridge {
    return this.bridge;
  }
}

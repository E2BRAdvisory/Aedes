import type { Interaction, WhiteboardBridge } from '../bridge';
import type { ToolId, ToolStyle } from '../constants';
import type { CanvasEvents, CanvasLike, FabricLike } from '../fabricTypes';

/** What a tool may use: the canvas, the bridge to the board, the current colours, and timers that die with the board. */
export interface ToolContext {
  readonly canvas: CanvasLike;
  readonly fabric: FabricLike;
  readonly bridge: WhiteboardBridge;
  style(): ToolStyle;
  /** Runs `fn` after `ms` on the controller's clock; a pending call is dropped when the board is disposed. */
  after(ms: number, fn: () => void): void;
}

/** The common interface of the tools (`tools/*.ts`, one per file). A tool is created once and activated and deactivated as the user switches. */
export interface Tool {
  readonly id: ToolId;
  /** How the objects of the board react while this tool is active. */
  readonly interaction: Interaction;
  activate(ctx: ToolContext): void;
  /** Removes every listener and canvas setting of `activate`. Idempotent. */
  deactivate(): void;
  /** The colours or the size changed while the tool is active. */
  styleChanged?(): void;
}

/** Shared plumbing: the context, the listeners to remove at `deactivate`, and the canvas settings to restore. */
export abstract class BaseTool implements Tool {
  abstract readonly id: ToolId;
  abstract readonly interaction: Interaction;
  protected ctx: ToolContext | null = null;
  private offs: (() => void)[] = [];

  activate(ctx: ToolContext): void {
    this.deactivate();
    this.ctx = ctx;
    ctx.canvas.defaultCursor = 'default';
    ctx.canvas.hoverCursor = 'move';
    this.onActivate(ctx);
  }

  deactivate(): void {
    const ctx = this.ctx;
    if (ctx === null) return;
    for (const off of this.offs.splice(0)) off();
    this.onDeactivate?.(ctx);
    ctx.canvas.isDrawingMode = false;
    ctx.canvas.defaultCursor = 'default';
    ctx.canvas.hoverCursor = 'move';
    this.ctx = null;
  }

  protected listen<K extends keyof CanvasEvents>(name: K, handler: (event: CanvasEvents[K]) => void): void {
    if (this.ctx) this.offs.push(this.ctx.canvas.on(name, handler));
  }

  /** The colours or the size changed while the tool is active. */
  styleChanged(): void {
    // nothing by default
  }

  protected abstract onActivate(ctx: ToolContext): void;
  protected onDeactivate?(ctx: ToolContext): void;
}

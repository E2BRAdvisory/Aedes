/** Shared types of the annotation tools (P5-T08): plain TypeScript, no React, no DOM. Points are normalised over the content (0..1). */
import type { AnnotationsApi, Pt, Rect, ScreenView, ShapeItem, TextItem } from '../../../app/services';

export const TOOL_IDS = ['select', 'pencil', 'highlighter', 'vanishing', 'laser', 'circle', 'rectangle', 'diamond', 'arrow', 'text', 'eraser'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

/** Tools whose gesture ends in a stored shape from two points (the drag corners / the arrow tail and head). */
export const TWO_POINT_TOOLS = ['circle', 'rectangle', 'diamond', 'arrow'] as const;
export type TwoPointTool = (typeof TWO_POINT_TOOLS)[number];

/** The three sizes of the toolbar, as normalised widths of the content (the wire limit is 0.001..0.05). */
export const WIDTHS = { thin: 0.003, medium: 0.006, thick: 0.012 } as const;
export type WidthName = keyof typeof WIDTHS;

/** What the drawing tools draw with. */
export interface Brush {
  readonly color: string;
  readonly width: number;
}

/** What is drawn on top of the picture while a gesture runs (a ghost of the item being dragged, a shape being sized). */
export interface Preview {
  readonly shapes: readonly ShapeItem[];
  readonly texts: readonly TextItem[];
  /** Annotations that the ghost replaces (not drawn while the gesture runs). */
  readonly hidden: ReadonlySet<string>;
}

export const NO_PREVIEW: Preview = { shapes: [], texts: [], hidden: new Set() };

/** The part of the API the gestures use (and tests fake). */
export type GestureApi = Pick<
  AnnotationsApi,
  'beginStroke' | 'laser' | 'laserEnd' | 'createShape' | 'moveShape' | 'moveText' | 'deleteShape' | 'deleteText' | 'canEdit' | 'selfId'
>;

export interface GestureContext {
  readonly api: GestureApi;
  readonly owner: string;
  readonly brush: Brush;
  /** The picture, for hit tests (read when the gesture starts and on every move). */
  view(): ScreenView;
  /** Content rectangle in pixels (hit tolerances are in pixels). */
  rect(): Rect;
  /** Measures a text for hit tests and bounds. */
  readonly measure: (text: string, font: string) => number;
  /** The gesture selected an annotation (or nothing, `null`). */
  select(id: string | null): void;
  selected(): string | null;
  /** The text tool was clicked at a point: open the editor there. */
  openText(at: Pt): void;
  /** A command refused or failed: the overlay toasts it. */
  failed(code: string): void;
}

export interface Gesture {
  move(p: Pt): void;
  /** The pointer was released at `p`. Resolves when the commands it started are settled. */
  end(p: Pt): Promise<void>;
  /** The pointer was cancelled, the permission revoked, the overlay closed. */
  cancel(): void;
  preview(): Preview;
}

/** What `api.createShape` and friends answer. */
export interface Outcome {
  readonly ok: boolean;
  readonly code?: string;
}

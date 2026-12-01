/**
 * Shapes shared by the annotation model, the session, the store buffer and the overlay (P5-T08).
 *
 * `AnnotateInbound` is what the store bindings hand over for every annotation-related fact of the room: a validated server
 * frame (with the envelope `senderId`, set by the server and the only identity of a drawer), the replay of `room.joined`, the end
 * of a shared screen and the departure of a peer. The frames have gone through the relay codec already (`#clavis`): a body that
 * could not be opened never got here, a body that is still sealed (no key in this room) is counted and ignored by the model.
 */
import type { AnnotationsState, S2CPayloadMap, ShapeTool, StrokeTool, TextBody } from '../../signaling/protocol.gen';
import type { Pt } from './coords';

export type { Pt } from './coords';

export const ANNOTATE_FRAME_TYPES = [
  'annotate.permissions',
  'annotate.stroke',
  'annotate.laser',
  'annotate.shape.create',
  'annotate.shape.restore',
  'annotate.shape.move',
  'annotate.shape.delete',
  'annotate.shape.clear',
  'annotate.text.draft',
  'annotate.text.create',
  'annotate.text.restore',
  'annotate.text.update',
  'annotate.text.move',
  'annotate.text.delete',
  'annotate.text.clear',
] as const;

export type AnnotateFrameType = (typeof ANNOTATE_FRAME_TYPES)[number];

/** Relayed only, never stored by the hub: the buffer of the store lets them go stale, the stored ones it keeps. */
export const EPHEMERAL_TYPES: readonly AnnotateFrameType[] = ['annotate.stroke', 'annotate.laser', 'annotate.text.draft'];

export type AnnotateFrame = {
  [K in AnnotateFrameType]: {
    readonly kind: 'frame';
    readonly type: K;
    /** Envelope `senderId` (server-set). Absent only on the cleanup frames of the hub itself (`annotate.text.delete` of a departed drawer). */
    readonly senderId: string | undefined;
    readonly payload: S2CPayloadMap[K];
    /** Local arrival time (ms, the clock of the bindings). */
    readonly at: number;
  };
}[AnnotateFrameType];

export type AnnotateInbound =
  | AnnotateFrame
  | { readonly kind: 'replay'; readonly state: AnnotationsState; readonly at: number }
  | { readonly kind: 'screen_stopped'; readonly owner: string; readonly at: number }
  | { readonly kind: 'peer_left'; readonly peerId: string; readonly at: number };

export const isAnnotateFrameType = (type: string): type is AnnotateFrameType => (ANNOTATE_FRAME_TYPES as readonly string[]).includes(type);

// ---- what the model holds ----------------------------------------------------------------------------------------

export interface ShapeItem {
  readonly kind: 'shape';
  readonly id: string;
  readonly owner: string;
  readonly drawer: string;
  readonly tool: ShapeTool;
  readonly color: string;
  readonly width: number;
  readonly points: readonly Pt[];
  /** Order of storing, the paint order. */
  readonly seq: number;
}

export interface TextItem {
  readonly kind: 'text';
  readonly id: string;
  readonly owner: string;
  readonly drawer: string;
  readonly body: Readonly<TextBody>;
  readonly seq: number;
}

export type StoredItem = ShapeItem | TextItem;

/** A stroke being drawn (or just drawn) by a peer: a preview of a pencil/highlighter shape, or the vanishing ink itself. */
export interface LiveStroke {
  readonly key: number;
  readonly owner: string;
  readonly drawer: string;
  readonly tool: StrokeTool;
  readonly color: string;
  readonly width: number;
  readonly points: readonly Pt[];
  /** More segments may come (no `end` yet). */
  readonly open: boolean;
  readonly updatedAt: number;
  /** When the stroke disappears (fade over the last second). */
  readonly expiresAt: number;
}

export interface LaserDot extends Pt {
  readonly at: number;
}

export interface LaserTrail {
  readonly owner: string;
  readonly drawer: string;
  readonly points: readonly LaserDot[];
  readonly expiresAt: number;
}

export interface TextDraft {
  readonly owner: string;
  readonly id: string;
  readonly drawer: string;
  readonly body: Readonly<TextBody>;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface ScreenView {
  readonly owner: string;
  /** The owner lets the others draw. */
  readonly allowed: boolean;
  /** Changes with every change of this screen (a cheap `useSyncExternalStore` key). */
  readonly rev: number;
  readonly shapes: readonly ShapeItem[];
  readonly texts: readonly TextItem[];
  readonly strokes: readonly LiveStroke[];
  readonly lasers: readonly LaserTrail[];
  readonly drafts: readonly TextDraft[];
  /** Something in the view fades with time: the renderer keeps redrawing. */
  readonly animating: boolean;
}

export type IgnoreReason = 'unreadable' | 'invalid' | 'forbidden' | 'unknown' | 'exists' | 'limit' | 'unattributed';

export interface ModelCounts {
  readonly shapes: number;
  readonly texts: number;
  /** Bodies that exist on the hub but cannot be shown here (sealed without a key). */
  readonly unreadable: number;
  readonly ignored: Readonly<Record<IgnoreReason, number>>;
}

export interface AnnotateClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_ANNOTATE_CLOCK: AnnotateClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

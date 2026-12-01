/**
 * The annotation frame types the bindings hand to the store (P5-T08). The store may not import values from core, so the list is
 * written here; `src/app/services.annotations.test.ts` keeps it equal to `ANNOTATE_FRAME_TYPES` / `EPHEMERAL_TYPES` of
 * `core/collab/annotations/types.ts`.
 */
import type { AnnotateFrameType } from '../core/collab/annotations/types';

export const ANNOTATE_FRAME_TYPES: readonly AnnotateFrameType[] = [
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
];

/** Relayed only, never stored by the hub: they go stale in the buffer. */
export const EPHEMERAL_TYPES: readonly AnnotateFrameType[] = ['annotate.stroke', 'annotate.laser', 'annotate.text.draft'];

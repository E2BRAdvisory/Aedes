/** Test helpers of the annotation engine: a manual clock and frame builders (not imported by production code). */
import type { AnnotationsState, S2CPayloadMap, ShapeBody, TextBody } from '../../signaling/protocol.gen';
import type { AnnotateClock, AnnotateFrame, AnnotateFrameType, AnnotateInbound } from './types';

export const OWNER = '0190a5c2-7e00-7000-8000-000000000001';
export const ALICE = '0190a5c2-7e00-7000-8000-000000000002';
export const BOB = '0190a5c2-7e00-7000-8000-000000000003';
export const CAROL = '0190a5c2-7e00-7000-8000-000000000004';

/** Time stands still until `advance`; timers fire in order of their due time. */
export class ManualClock implements AnnotateClock {
  private t = 1_000_000;
  private next = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get pending(): number {
    return this.timers.size;
  }

  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let first: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (first === undefined || e[1].at < first[1].at)) first = e;
      if (first === undefined) break;
      this.timers.delete(first[0]);
      this.t = Math.max(this.t, first[1].at);
      first[1].fn();
    }
    this.t = end;
  }
}

/** `senderId: null` = a frame the hub wrote itself (no sender on the envelope). */
export function frame<K extends AnnotateFrameType>(type: K, payload: S2CPayloadMap[K], senderId: string | null = ALICE, at = 0): AnnotateFrame {
  return { kind: 'frame', type, senderId: senderId ?? undefined, payload, at } as unknown as AnnotateFrame;
}

export const shapeBody = (over: Partial<ShapeBody> = {}): ShapeBody => ({
  tool: 'pencil',
  color: '#ff0000',
  width: 0.01,
  points: [
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.9 },
  ],
  ...over,
});

export const textBody = (over: Partial<TextBody> = {}): TextBody => ({
  text: 'hello',
  x: 0.2,
  y: 0.3,
  color: '#00ff00',
  fontSize: 16,
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  boxWidth: 0.3,
  textAlign: 'left',
  backgroundColor: 'transparent',
  rotation: 0,
  ...over,
});

export const emptyState = (over: Partial<AnnotationsState> = {}): AnnotationsState => ({ disabled: [], shapes: [], texts: [], ...over });
export const replayOf = (state: AnnotationsState): AnnotateInbound => ({ kind: 'replay', state, at: 0 });

export type Placement = 'top' | 'bottom' | 'start' | 'end';
/** Cross-axis alignment: centred on the anchor, or flush with its start edge (menus, selects). */
export type Align = 'center' | 'start';

export interface Rect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface PositionInput {
  anchor: Rect;
  floating: { readonly width: number; readonly height: number };
  viewport: { readonly width: number; readonly height: number };
  placement: Placement;
  align?: Align;
  /** Gap between anchor and floating element, px. */
  offset?: number;
  /** Viewport margin kept free on every side, px. */
  margin?: number;
  /** Document direction: `start`/`end` are logical and flip with it. */
  rtl?: boolean;
}

export interface PositionResult {
  x: number;
  y: number;
  /** Placement actually used after flipping. */
  placement: Placement;
}

type Side = 'top' | 'bottom' | 'left' | 'right';
const OPPOSITE: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

function resolveSide(placement: Placement, rtl: boolean): Side {
  if (placement === 'start') return rtl ? 'right' : 'left';
  if (placement === 'end') return rtl ? 'left' : 'right';
  return placement;
}

function toPlacement(side: Side, rtl: boolean): Placement {
  if (side === 'top' || side === 'bottom') return side;
  const isStart = (side === 'left') !== rtl;
  return isStart ? 'start' : 'end';
}

/**
 * Pure placement maths for popovers (Tooltip, Menu): puts the floating box next to the anchor on the requested side,
 * flips to the opposite side when it does not fit and the other does, then clamps into the viewport.
 */
export function computePosition(input: PositionInput): PositionResult {
  const { anchor, floating, viewport, placement, align = 'center', offset = 8, margin = 8, rtl = false } = input;
  const fits = (side: Side): boolean => {
    switch (side) {
      case 'top':
        return anchor.top - offset - floating.height >= margin;
      case 'bottom':
        return anchor.top + anchor.height + offset + floating.height <= viewport.height - margin;
      case 'left':
        return anchor.left - offset - floating.width >= margin;
      case 'right':
        return anchor.left + anchor.width + offset + floating.width <= viewport.width - margin;
    }
  };

  let side = resolveSide(placement, rtl);
  if (!fits(side) && fits(OPPOSITE[side])) side = OPPOSITE[side];

  let x: number;
  let y: number;
  if (side === 'top' || side === 'bottom') {
    y = side === 'top' ? anchor.top - offset - floating.height : anchor.top + anchor.height + offset;
    if (align === 'center') x = anchor.left + anchor.width / 2 - floating.width / 2;
    else x = rtl ? anchor.left + anchor.width - floating.width : anchor.left;
  } else {
    x = side === 'left' ? anchor.left - offset - floating.width : anchor.left + anchor.width + offset;
    if (align === 'center') y = anchor.top + anchor.height / 2 - floating.height / 2;
    else y = anchor.top;
  }

  const maxX = Math.max(margin, viewport.width - margin - floating.width);
  const maxY = Math.max(margin, viewport.height - margin - floating.height);
  return {
    x: Math.round(Math.min(Math.max(x, margin), maxX)),
    y: Math.round(Math.min(Math.max(y, margin), maxY)),
    placement: toPlacement(side, rtl),
  };
}

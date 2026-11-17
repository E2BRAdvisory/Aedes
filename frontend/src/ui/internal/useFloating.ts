import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

import { isRtl } from './direction';
import { computePosition, type Align, type Placement } from './position';

export interface UseFloatingOptions {
  open: boolean;
  anchorRef: RefObject<Element | null>;
  floatingRef: RefObject<HTMLElement | null>;
  placement?: Placement;
  align?: Align;
  offset?: number;
}

export interface Floating {
  /** `position: fixed` coordinates; hidden until measured so that the first frame does not flash at 0,0. */
  style: CSSProperties;
  /** Placement after flipping, for arrow/animation styling. */
  placement: Placement;
  /**
   * True once the element has been measured and placed (it is no longer `visibility: hidden`). Browsers refuse
   * `focus()` on a hidden element: move focus into a floating layer only when this is true.
   */
  ready: boolean;
}

/**
 * Positions a floating element (already rendered, `position: fixed`) next to its anchor while `open`, and keeps it in
 * place on resize and on scroll of any ancestor.
 */
export function useFloating({ open, anchorRef, floatingRef, placement = 'bottom', align = 'center', offset = 8 }: UseFloatingOptions): Floating {
  const [state, setState] = useState<{ x: number; y: number; placement: Placement } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setState(null);
      return;
    }
    const update = () => {
      const anchor = anchorRef.current;
      const floating = floatingRef.current;
      if (anchor === null || floating === null) return;
      const a = anchor.getBoundingClientRect();
      const f = floating.getBoundingClientRect();
      const rtl = isRtl(anchor);
      setState(
        computePosition({
          anchor: { left: a.left, top: a.top, width: a.width, height: a.height },
          floating: { width: f.width, height: f.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          placement,
          align,
          offset,
          rtl,
        }),
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, anchorRef, floatingRef, placement, align, offset]);

  return {
    style: state === null ? { top: 0, left: 0, visibility: 'hidden' } : { top: state.y, left: state.x },
    placement: state?.placement ?? placement,
    ready: state !== null,
  };
}

import { cloneElement, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react';

import './Tooltip.css';
import { Portal } from './internal/Portal';
import type { Placement } from './internal/position';
import { useFloating } from './internal/useFloating';

/** The props `Tooltip` reads from and adds to its trigger. */
interface TriggerProps {
  'aria-describedby'?: string;
  'aria-label'?: string;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface TooltipProps {
  /** Tooltip content (already translated). Keep it short; it is supplementary, never the only place for essential info. */
  content: ReactNode;
  /**
   * Exactly one focusable element: the tooltip describes it (`aria-describedby`). A `disabled` button receives no
   * pointer events in browsers: wrap it in a `span` and put the tooltip on the span (or use `aria-disabled`).
   */
  children: ReactElement<TriggerProps>;
  /** Default `top`. `start`/`end` are logical (flip in RTL). Flips to the opposite side when it does not fit. */
  placement?: Placement;
  /** Hover delay before showing, ms. Keyboard focus shows immediately. Default 400. */
  delay?: number;
  /**
   * Use the tooltip text as the trigger's accessible name (`aria-label`) instead of a description. For icon-only
   * triggers without their own label; needs a string `content`. Keeps the label in sync when the language changes.
   */
  asLabel?: boolean;
  disabled?: boolean;
}

const CLOSE_DELAY_MS = 100;

function isKeyboardFocus(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true; // environments without :focus-visible: err on the side of showing the hint
  }
}

/**
 * Tooltip for a trigger element. Opens on hover (after `delay`) and on keyboard focus, closes on leave, blur, Escape
 * or press; the bubble itself is hoverable (WCAG 1.4.13) and has `role="tooltip"`. Touch pointers do not open it.
 */
export function Tooltip({ content, children, placement = 'top', delay = 400, asLabel = false, disabled = false }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = () => {
    if (openTimer.current !== null) clearTimeout(openTimer.current);
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  };
  useEffect(() => clearTimers, []);

  const show = (element: HTMLElement, wait: number) => {
    if (disabled) return;
    clearTimers();
    anchor.current = element;
    if (wait <= 0) setOpen(true);
    else openTimer.current = setTimeout(() => {
      setOpen(true);
    }, wait);
  };
  const hide = (wait = 0) => {
    clearTimers();
    if (wait <= 0) setOpen(false);
    else closeTimer.current = setTimeout(() => {
      setOpen(false);
    }, wait);
  };

  const trigger = children.props;
  const hasLabel = asLabel && typeof content === 'string' && trigger['aria-label'] === undefined;
  const bubbleVisible = open && !disabled;

  const props: TriggerProps = {
    onPointerEnter: (event) => {
      trigger.onPointerEnter?.(event);
      if (event.pointerType !== 'touch') show(event.currentTarget, delay);
    },
    onPointerLeave: (event) => {
      trigger.onPointerLeave?.(event);
      hide(CLOSE_DELAY_MS);
    },
    onPointerDown: (event) => {
      trigger.onPointerDown?.(event);
      hide();
    },
    onFocus: (event) => {
      trigger.onFocus?.(event);
      if (isKeyboardFocus(event.currentTarget)) show(event.currentTarget, 0);
    },
    onBlur: (event) => {
      trigger.onBlur?.(event);
      hide();
    },
    onKeyDown: (event) => {
      trigger.onKeyDown?.(event);
    },
    ...(hasLabel ? { 'aria-label': content } : {}),
    ...(!asLabel && bubbleVisible ? { 'aria-describedby': [trigger['aria-describedby'], id].filter(Boolean).join(' ') } : {}),
  };

  return (
    <>
      {cloneElement(children, props)}
      {bubbleVisible && (
        <Portal>
          <Bubble
            id={id}
            anchor={anchor}
            placement={placement}
            onEnter={clearTimers}
            onLeave={() => {
              hide(CLOSE_DELAY_MS);
            }}
            onEscape={() => {
              hide();
            }}
          >
            {content}
          </Bubble>
        </Portal>
      )}
    </>
  );
}

function Bubble({
  id,
  anchor,
  placement,
  onEnter,
  onLeave,
  onEscape,
  children,
}: {
  id: string;
  anchor: { current: HTMLElement | null };
  placement: Placement;
  onEnter: () => void;
  onLeave: () => void;
  onEscape: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { style } = useFloating({ open: true, anchorRef: anchor, floatingRef: ref, placement });

  // While open, the tooltip consumes Escape in the capture phase at the document (WCAG 1.4.13 "dismissible": it goes
  // away wherever focus is, and the same key must not also close the Dialog or Drawer that contains the trigger).
  // Escape that cancels an IME composition (`isComposing`) is left alone: it belongs to the input method.
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      escapeRef.current();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  return (
    <div ref={ref} id={id} role="tooltip" className="ae-tooltip" style={style} onPointerEnter={onEnter} onPointerLeave={onLeave}>
      {children}
    </div>
  );
}

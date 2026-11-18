import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { useI18n } from '../../i18n/react';
import { useViewStore, viewStore } from '../../store/viewStore';
import { announce, usePrefersReducedMotion } from '../../ui';
import {
  clampPip,
  cornerStep,
  pipPosition,
  pipSize,
  snapCorner,
  splitDirection,
  type ArrowKey,
  type Box,
  type Corner,
  type Point,
} from './layouts';
import { useElementSize } from './useElementSize';

export interface ScreenCameraLayoutProps {
  /** `pip`: the camera floats over the screen and can be moved; `split`: screen and camera share the stage. */
  mode: 'pip' | 'split';
  screen: ReactNode;
  camera: ReactNode;
}

const ARROWS: readonly string[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

/**
 * Screen + camera of one sharer in one stage. Separate mode needs no component (two ordinary tiles). Geometry comes from
 * `layouts.ts`; the numbers reach the CSS as custom properties written through the CSSOM (no `style` attribute).
 */
export function ScreenCameraLayout({ mode, screen, camera }: ScreenCameraLayoutProps) {
  const ref = useRef<HTMLDivElement>(null);
  const size = useElementSize(ref);
  if (mode === 'split') {
    return (
      <div ref={ref} className="sp-split" data-direction={splitDirection(size)} data-testid="sp-split">
        <div className="sp-split__screen">{screen}</div>
        <div className="sp-split__camera">{camera}</div>
      </div>
    );
  }
  return (
    <div ref={ref} className="sp-pip-stage" data-testid="sp-pip-stage">
      <div className="sp-pip-stage__screen">{screen}</div>
      <FloatingCamera box={size}>{camera}</FloatingCamera>
    </div>
  );
}

function FloatingCamera({ box, children }: { box: Box; children: ReactNode }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  const corner = useViewStore((s) => s.pipCorner);
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; start: Point; from: Point } | null>(null);
  const boxRef = useRef(box);
  const sizeOf = useCallback((b: Box): Box => pipSize(b), []);

  const place = useCallback((position: Point, dimensions: Box): void => {
    const element = ref.current;
    if (!element) return;
    element.style.setProperty('--sp-pip-x', `${Math.round(position.x)}px`);
    element.style.setProperty('--sp-pip-y', `${Math.round(position.y)}px`);
    element.style.setProperty('--sp-pip-w', `${dimensions.width}px`);
    element.style.setProperty('--sp-pip-h', `${dimensions.height}px`);
  }, []);

  // Docked position follows the corner and the stage size (rotation, window resize); never while a drag is in flight.
  useLayoutEffect(() => {
    boxRef.current = box;
    if (drag.current || !(box.width > 0) || !(box.height > 0)) return;
    const dimensions = sizeOf(box);
    place(pipPosition(corner, box, dimensions), dimensions);
  }, [box, corner, place, sizeOf]);

  // A drag in flight when the component goes away (peer left, layout switched) is simply dropped.
  useEffect(
    () => () => {
      drag.current = null;
    },
    [],
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const target = event.target;
    const handle = event.currentTarget.querySelector('.sp-pip__handle');
    // the tile's own buttons (menu) keep their clicks; the handle and the picture drag
    if (target instanceof Element) {
      const button = target.closest('button, input, [role="menu"]');
      if (button !== null && button !== handle) return;
    }
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const parent = element.parentElement?.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      from: { x: rect.left - (parent?.left ?? 0), y: rect.top - (parent?.top ?? 0) },
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // best effort
    }
    element.dataset['dragging'] = 'true';
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId) return;
    const dimensions = sizeOf(boxRef.current);
    place(clampPip({ x: current.from.x + event.clientX - current.start.x, y: current.from.y + event.clientY - current.start.y }, boxRef.current, dimensions), dimensions);
  };
  const finish = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId) return;
    drag.current = null;
    const element = ref.current;
    if (element) element.dataset['dragging'] = 'false';
    const dimensions = sizeOf(boxRef.current);
    const dropped = clampPip({ x: current.from.x + event.clientX - current.start.x, y: current.from.y + event.clientY - current.start.y }, boxRef.current, dimensions);
    const next = snapCorner(dropped, boxRef.current, dimensions);
    viewStore.getState().setPipCorner(next);
    place(pipPosition(next, boxRef.current, dimensions), dimensions); // same corner: the layout effect would not run
  };

  const cornerName = (c: Corner): string =>
    c === 'tl' ? t('top left', { ns: 'labels' }) : c === 'tr' ? t('top right', { ns: 'labels' }) : c === 'bl' ? t('bottom left', { ns: 'labels' }) : t('bottom right', { ns: 'labels' });

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!ARROWS.includes(event.key)) return;
    event.preventDefault();
    const next = cornerStep(viewStore.getState().pipCorner, event.key as ArrowKey);
    if (next === viewStore.getState().pipCorner) return;
    viewStore.getState().setPipCorner(next);
    announce(t('Camera moved to the {{corner}}', { ns: 'toasts', vars: { corner: cornerName(next) } }));
  };

  return (
    <div
      ref={ref}
      className="sp-pip"
      data-corner={corner}
      data-dragging="false"
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-testid="sp-pip"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
    >
      <button
        type="button"
        className="sp-pip__handle"
        aria-label={t('Move the camera preview (arrow keys move it to another corner)', { ns: 'labels' })}
        onKeyDown={onKeyDown}
      />
      {children}
    </div>
  );
}

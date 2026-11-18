import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useSettingsStore } from '../../store/settingsStore';
import { createAutoHide, DOCK_AUTO_HIDE_MS, type AutoHide } from './autoHide';
import './Instrumenta.css';

export interface DockVisibilityProps {
  children: ReactNode;
  /** Idle time before the dock hides. */
  delayMs?: number;
  /** Test seam for the clock. */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

const MENU_OPEN = '[role="menu"]:not([hidden]), [aria-expanded="true"]';

/**
 * Position and visibility of the dock. `keepButtonsVisible` on: always shown. Off: it fades out after a few idle seconds
 * and comes back with pointer movement, a touch, a key press or keyboard focus inside it. It never hides while the
 * pointer is over it, while focus is inside it or while a menu of the dock is open. `barPosition` (`bottom`/`top`) is
 * exposed as `data-position`. With `prefers-reduced-motion` the change is instant (see Instrumenta.css).
 */
export function DockVisibility({ children, delayMs = DOCK_AUTO_HIDE_MS, schedule, cancel }: DockVisibilityProps) {
  const keep = useSettingsStore((s) => s.keepButtonsVisible);
  const position = useSettingsStore((s) => s.barPosition);
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<AutoHide | null>(null);
  const hovering = useRef(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const autoHide = createAutoHide({
      delayMs,
      ...(schedule ? { schedule } : {}),
      ...(cancel ? { cancel } : {}),
      canHide: () => !hovering.current && !element.contains(document.activeElement) && element.querySelector(MENU_OPEN) === null && document.querySelector('[role="menu"]:not([hidden])') === null,
      onChange: setHidden,
    });
    timer.current = autoHide;
    const poke = (): void => {
      autoHide.poke();
    };
    document.addEventListener('pointermove', poke, { passive: true });
    document.addEventListener('pointerdown', poke, { passive: true });
    document.addEventListener('touchstart', poke, { passive: true });
    document.addEventListener('keydown', poke, { passive: true });
    const onEnter = (): void => {
      hovering.current = true;
      autoHide.poke();
    };
    const onLeave = (): void => {
      hovering.current = false;
      autoHide.poke();
    };
    element.addEventListener('pointerenter', onEnter);
    element.addEventListener('pointerleave', onLeave);
    element.addEventListener('focusin', poke);
    return () => {
      document.removeEventListener('pointermove', poke);
      document.removeEventListener('pointerdown', poke);
      document.removeEventListener('touchstart', poke);
      document.removeEventListener('keydown', poke);
      element.removeEventListener('pointerenter', onEnter);
      element.removeEventListener('pointerleave', onLeave);
      element.removeEventListener('focusin', poke);
      autoHide.dispose();
      timer.current = null;
    };
  }, [delayMs, schedule, cancel]);

  useEffect(() => {
    timer.current?.setEnabled(!keep);
  }, [keep]);

  return (
    <div ref={ref} className="ins-visibility" data-position={position} data-hidden={hidden && !keep ? 'true' : undefined}>
      {children}
    </div>
  );
}

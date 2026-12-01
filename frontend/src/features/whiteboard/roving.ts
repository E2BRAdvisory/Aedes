import { useEffect, useRef, type FocusEvent, type KeyboardEvent } from 'react';

/**
 * Roving tabindex of a `role="toolbar"`: one tab stop, Left/Right (mirrored in RTL) move between the `[data-ae-tb]`
 * controls, Home and End jump to the ends. Only events that start on one of the toolbar's own controls count, so the items of
 * an open menu (rendered in a portal, bubbling through React) keep their own keys.
 */
export function useRovingToolbar() {
  const ref = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLElement | null>(null);
  const all = (): HTMLElement[] => [...(ref.current?.querySelectorAll<HTMLElement>('[data-ae-tb]') ?? [])];
  const enabled = (): HTMLElement[] => all().filter((el) => !(el as HTMLButtonElement).disabled);
  const apply = (): void => {
    const live = enabled();
    const current = activeRef.current !== null && live.includes(activeRef.current) ? activeRef.current : (live[0] ?? null);
    for (const el of all()) el.tabIndex = el === current ? 0 : -1;
  };
  useEffect(apply);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    if (!ref.current?.contains(target) || !target.hasAttribute('data-ae-tb')) return;
    const list = enabled();
    const i = list.indexOf(target);
    if (i < 0) return;
    const rtl = getComputedStyle(ref.current).direction === 'rtl';
    let next: number;
    if (e.key === 'ArrowRight') next = rtl ? i - 1 : i + 1;
    else if (e.key === 'ArrowLeft') next = rtl ? i + 1 : i - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    else return;
    e.preventDefault();
    const el = list[(next + list.length) % list.length];
    if (el) {
      activeRef.current = el;
      el.focus();
    }
  };
  const onFocus = (e: FocusEvent<HTMLDivElement>): void => {
    const t = e.target as HTMLElement;
    if (t.hasAttribute('data-ae-tb')) {
      activeRef.current = t;
      apply();
    }
  };
  return { ref, onKeyDown, onFocus };
}

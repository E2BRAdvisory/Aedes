import { useLayoutEffect, useState, type RefObject } from 'react';

/** Width of an element (0 while unknown), kept current by a `ResizeObserver` that is disconnected on unmount. */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const apply = (w: number): void => {
      const rounded = Math.round(w);
      setWidth((prev) => (prev === rounded ? prev : rounded));
    };
    apply(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) apply(entry.contentRect.width);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [ref]);
  return width;
}

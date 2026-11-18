import { useLayoutEffect, useState, type RefObject } from 'react';

/** Real sizes (px) of the dock, read from the computed style so touch sizing and the theme tokens are honoured. */
export interface DockMetrics {
  /** `--ae-control-md`: an icon button. */
  control: number;
  /** `--ae-control-md` too on coarse pointers (the device chevrons grow to it), `--ae-control-sm` otherwise. */
  small: number;
  gap: number;
  /** Horizontal padding and borders of the wrapper and of the toolbar. */
  chrome: number;
}

// Used only while the style cannot be read (first render, environments without the stylesheet).
const FALLBACK: DockMetrics = { control: 36, small: 28, gap: 8, chrome: 40 };

const px = (value: string, fallback: number): number => {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
};

export function readDockMetrics(wrap: HTMLElement, bar: HTMLElement): DockMetrics {
  const barStyle = getComputedStyle(bar);
  const wrapStyle = getComputedStyle(wrap);
  // The size tokens are defined on :root (ui/base.css), where the coarse-pointer override also applies.
  const rootStyle = getComputedStyle(document.documentElement);
  const control = px(rootStyle.getPropertyValue('--ae-control-md'), FALLBACK.control);
  const sm = px(rootStyle.getPropertyValue('--ae-control-sm'), FALLBACK.small);
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return {
    control,
    small: coarse ? control : sm,
    gap: px(barStyle.columnGap, FALLBACK.gap),
    chrome:
      px(barStyle.paddingInlineStart, 0) +
      px(barStyle.paddingInlineEnd, 0) +
      px(barStyle.borderInlineStartWidth, 0) +
      px(barStyle.borderInlineEndWidth, 0) +
      px(wrapStyle.paddingInlineStart, 0) +
      px(wrapStyle.paddingInlineEnd, 0) || FALLBACK.chrome,
  };
}

/** Re-reads the metrics when the dock width changes (viewport, zoom) and when the pointer type changes. */
export function useDockMetrics(wrapRef: RefObject<HTMLElement | null>, barRef: RefObject<HTMLElement | null>, width: number): DockMetrics {
  const [metrics, setMetrics] = useState<DockMetrics>(FALLBACK);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const bar = barRef.current;
    if (!wrap || !bar) return;
    const apply = (): void => {
      const next = readDockMetrics(wrap, bar);
      setMetrics((prev) => (prev.control === next.control && prev.small === next.small && prev.gap === next.gap && prev.chrome === next.chrome ? prev : next));
    };
    apply();
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(pointer: coarse)');
    query.addEventListener('change', apply);
    return () => {
      query.removeEventListener('change', apply);
    };
  }, [wrapRef, barRef, width]);
  return metrics;
}

import { useEffect, useRef, type RefObject } from 'react';

import { useViewStore, viewStore } from '../../store/viewStore';
import { clampPan, distanceBetween, IDENTITY_ZOOM, pinchView, shouldResetZoom, zoomAround, type PinchStart, type Point, type ZoomView } from './layouts';

export interface TouchZoomOptions {
  tileId: string;
  /** Pinch / pan / ctrl+wheel are live. A tile zoomed from its menu (scale above 1) can always be panned. */
  enabled: boolean;
  /** False while the element is not rendered yet (the tile renders nothing until its peer is known); re-attaches when it flips. */
  mounted?: boolean;
}

export interface TouchZoom {
  scale: number;
  /** Back to the fitted view. */
  reset: () => void;
}

const WHEEL_SENSITIVITY = 0.0025;

/**
 * Pinch zoom (1x to 6x), pan limited to the edges and ctrl+wheel zoom for one tile, driven by pointer events with
 * capture. The element keeps the geometry in custom properties (`--sp-zoom`, `--sp-pan-x`, `--sp-pan-y`, written
 * through the CSSOM) that `Spatium.css` turns into a transform of the video. The scale lives in `viewStore` (the tile
 * menu steps it, and reads it for its disabled states); pan lives here. The view is reset only when the element's WIDTH
 * changes (rotation, window resize): a height-only change (soft keyboard, collapsing browser bars) keeps the zoom.
 * `touch-action` is `pan-x pan-y` while fitted (the page still scrolls, the pinch reaches us) and `none` while zoomed
 * (a drag pans the picture). Every listener and the observer are removed on cleanup.
 */
export function useTouchZoom(ref: RefObject<HTMLElement | null>, { tileId, enabled, mounted = true }: TouchZoomOptions): TouchZoom {
  const scale = useViewStore((s) => s.zoom[tileId] ?? 1);
  const view = useRef<ZoomView>(IDENTITY_ZOOM);

  const write = (element: HTMLElement): void => {
    const v = view.current;
    element.dataset['zoomed'] = v.scale > 1 ? 'true' : 'false';
    if (v.scale <= 1) {
      // Fitted: leave no trace (a tile that was never zoomed keeps a markup without a `style` attribute).
      for (const name of ['--sp-zoom', '--sp-pan-x', '--sp-pan-y']) element.style.removeProperty(name);
      if (element.getAttribute('style') === '') element.removeAttribute('style');
      return;
    }
    element.style.setProperty('--sp-zoom', String(v.scale));
    element.style.setProperty('--sp-pan-x', `${Math.round(v.x * 10) / 10}px`);
    element.style.setProperty('--sp-pan-y', `${Math.round(v.y * 10) / 10}px`);
  };
  const writeRef = useRef(write);
  useEffect(() => {
    writeRef.current = write;
  });

  // Store -> element: the menu's zoom in / zoom out (or a reset) changes the scale around the centre of the tile.
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (view.current.scale !== scale) {
      const rect = element.getBoundingClientRect();
      view.current = scale <= 1 ? IDENTITY_ZOOM : zoomAround(view.current, scale, { x: 0, y: 0 }, { width: rect.width, height: rect.height });
    }
    writeRef.current(element);
  }, [ref, scale, mounted]);

  const zoomed = scale > 1;
  const zoomable = enabled || zoomed;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.dataset['zoomable'] = zoomable ? 'true' : 'false';
    if (!zoomable) return;

    const pointers = new Map<number, Point>();
    let pinch: PinchStart | null = null;
    let panFrom: { pointer: Point; view: ZoomView } | null = null;

    const box = () => {
      const rect = element.getBoundingClientRect();
      return { rect, size: { width: rect.width, height: rect.height } };
    };
    const centred = (clientX: number, clientY: number, rect: DOMRect): Point => ({ x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 });
    const midpointOf = (rect: DOMRect): { midpoint: Point; distance: number } | null => {
      const [a, b] = [...pointers.values()];
      if (!a || !b) return null;
      return { midpoint: centred((a.x + b.x) / 2, (a.y + b.y) / 2, rect), distance: distanceBetween(a, b) };
    };
    const commit = (): void => {
      viewStore.getState().setZoom(tileId, view.current.scale);
    };
    const rebaseline = (): void => {
      pinch = null;
      panFrom = null;
      const { rect } = box();
      const two = midpointOf(rect);
      if (two) pinch = { view: view.current, distance: two.distance, midpoint: two.midpoint };
      else if (pointers.size === 1 && view.current.scale > 1) {
        const only = [...pointers.values()][0];
        if (only) panFrom = { pointer: only, view: view.current };
      }
    };

    const capture = (pointerId: number): void => {
      try {
        element.setPointerCapture(pointerId);
      } catch {
        // capture is best effort (the pointer may already be gone, or the environment lacks it)
      }
    };
    const onDown = (event: PointerEvent): void => {
      // Buttons, sliders and menus inside the tile keep their own clicks: never track, never capture them.
      if (event.target instanceof Element && event.target.closest('button, input, [role="menu"]') !== null) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      rebaseline();
      // A plain tap on a fitted tile is left alone (no capture); a pinch or a pan of a zoomed one captures its pointers.
      if (pointers.size >= 2 || view.current.scale > 1) for (const id of pointers.keys()) capture(id);
    };
    const onMove = (event: PointerEvent): void => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const { rect, size } = box();
      const two = midpointOf(rect);
      if (pinch && two) {
        view.current = pinchView(pinch, two.distance, two.midpoint, size);
        writeRef.current(element);
      } else if (panFrom) {
        view.current = clampPan({ scale: panFrom.view.scale, x: panFrom.view.x + event.clientX - panFrom.pointer.x, y: panFrom.view.y + event.clientY - panFrom.pointer.y }, size);
        writeRef.current(element);
      }
    };
    const onEnd = (event: PointerEvent): void => {
      if (!pointers.delete(event.pointerId)) return;
      try {
        element.releasePointerCapture(event.pointerId);
      } catch {
        // already released
      }
      rebaseline();
      commit();
    };
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey) return; // plain wheel keeps scrolling the page
      event.preventDefault();
      const { rect, size } = box();
      view.current = zoomAround(view.current, view.current.scale * Math.exp(-event.deltaY * WHEEL_SENSITIVITY), centred(event.clientX, event.clientY, rect), size);
      writeRef.current(element);
      commit();
    };

    element.addEventListener('pointerdown', onDown);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerup', onEnd);
    element.addEventListener('pointercancel', onEnd);
    element.addEventListener('lostpointercapture', onEnd);
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerup', onEnd);
      element.removeEventListener('pointercancel', onEnd);
      element.removeEventListener('lostpointercapture', onEnd);
      element.removeEventListener('wheel', onWheel);
      pointers.clear();
    };
  }, [ref, tileId, zoomable, mounted]);

  // Width change (rotation, resize) resets the view; a height change does not.
  useEffect(() => {
    const element = ref.current;
    // Only a zoomed tile has anything to reset: fitted tiles do not observe (one observer per tile would be waste).
    if (!element || !zoomed || typeof ResizeObserver === 'undefined') return;
    let lastWidth = element.getBoundingClientRect().width;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const width = entry.contentRect.width;
      const reset = shouldResetZoom(lastWidth, width);
      lastWidth = width;
      if (!reset || view.current.scale === 1) return;
      view.current = IDENTITY_ZOOM;
      writeRef.current(element);
      viewStore.getState().setZoom(tileId, 1);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [ref, tileId, mounted, zoomed]);

  return {
    scale,
    reset: () => {
      viewStore.getState().setZoom(tileId, 1);
    },
  };
}

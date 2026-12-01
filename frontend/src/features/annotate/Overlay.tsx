import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';

import { annotateGeometry, getAnnotations, subscribeAnnotationsEngine, type AnnotationsApi, type Fit, type Pt, type Rect, type Size, type TextItem } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { collabStore, useCollabStore } from '../../store/collabStore';
import { usePeersStore } from '../../store/peersStore';
import { uiStore } from '../../store/uiStore';
import { announce } from '../../ui';
import { AnnotateToolbar } from './Toolbar';
import { TextTool } from './TextTool';
import './annotate.css';
import { DEFAULT_COLOR, FALLBACK_ACCENT, FALLBACK_BACKGROUND } from './tools/palette';
import { drawAnnotations, type Theme } from './tools/render';
import { startGesture } from './tools/index';
import { clampDelta, translate } from './tools/geometry';
import { NO_PREVIEW, WIDTHS, type Gesture, type GestureContext, type ToolId, type WidthName } from './tools/types';

export interface AnnotateOverlayProps {
  /** peerId of the sharer whose screen this overlay covers. */
  ownerPeerId: string;
  /**
   * The element that shows the screen (a `<video>`): its `videoWidth`/`videoHeight` give the size of the picture, so the overlay
   * knows where the letterbox bars are. Alternatively give `contentSize`.
   */
  video?: HTMLVideoElement | null;
  /** The pixel size of the picture when there is no element to ask. */
  contentSize?: Size | null;
  /** `object-fit` of the video element (default `contain`: the picture is letterboxed). */
  fit?: Fit;
  /** Test seam: the engine. Default: `getAnnotations()`. */
  api?: AnnotationsApi;
}

const NUDGE = 0.01;

/** A colour token resolved on `el`, or `fallback` when the tokens are not loaded. */
function token(el: Element, name: string, fallback: string): string {
  const v = getComputedStyle(el).getPropertyValue(name).trim();
  return v === '' ? fallback : v;
}

/**
 * The overlay of the annotations on a shared screen (P5-T08). It covers its positioned parent (the tile of the screen), paints the
 * annotations of that screen on a canvas over the letterboxed picture and, while the annotation mode is on (`collabStore.annotate`:
 * `active` and `ownerPeerId` = this screen), takes the pointer (mouse, touch, pen, with capture) for the tool in hand and shows the toolbar.
 * With the mode off it only shows what is drawn and lets every pointer through to the tile.
 *
 *  - positions are normalised over the letterboxed picture: a resize or a change of the bars keeps them where they were;
 *  - texts of peers are drawn as text, and listed as text for screen readers;
 *  - the keyboard works on the surface: Ctrl/Cmd+Z and Ctrl+Y undo and redo, Delete erases the selected annotation, the arrow keys move
 *    it, Enter edits a selected text, Escape leaves the mode;
 *  - a permission turned off by the owner in the middle of a stroke ends the stroke and says so.
 */
export function AnnotateOverlay({ ownerPeerId, video = null, contentSize = null, fit = 'contain', api: apiProp }: AnnotateOverlayProps) {
  const { t, translateError } = useI18n();
  // the engine of the visit: an overlay that is mounted before it exists, or across a rejoin, follows the replacement of the engine
  const engine = useSyncExternalStore(subscribeAnnotationsEngine, getAnnotations);
  const api = apiProp ?? engine;
  const owner = ownerPeerId;
  const active = useCollabStore((s) => s.annotate.active && s.annotate.ownerPeerId === owner);
  const subscribe = useMemo(() => (l: () => void) => api.subscribe(l), [api]);
  const view = useSyncExternalStore(subscribe, () => api.view(owner));
  // whether the screen is shared lives in the peers store: a change of it must re-evaluate the permission to draw
  usePeersStore((s) => (s.self?.peerId === owner ? s.self.status.screen : s.peers.get(owner)?.status.screen === true));
  const canDraw = api.canDraw(owner);

  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [intrinsic, setIntrinsic] = useState<Size | null>(contentSize);
  const [tool, setTool] = useState<ToolId>('pencil');
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [width, setWidth] = useState<WidthName>('medium');
  const [hidden, setHidden] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ at?: Pt; edit?: TextItem } | null>(null);

  const gesture = useRef<{ g: Gesture; pointer: number; tool: ToolId } | null>(null);
  const frame = useRef<number | null>(null);

  const rect: Rect | null = useMemo(() => (intrinsic === null ? null : annotateGeometry.contentRect(size, intrinsic, fit)), [size, intrinsic, fit]);
  const rectRef = useRef<Rect | null>(rect);
  const viewRef = useRef(view);
  const selectedRef = useRef(selected);
  const hiddenRef = useRef(hidden);
  const sizeRef = useRef(size);
  useEffect(() => {
    sizeRef.current = size;
    rectRef.current = rect;
    viewRef.current = view;
    selectedRef.current = selected;
    hiddenRef.current = hidden;
  });

  // ---- geometry: the size of the tile and of the picture ---------------------------------------------------------------------
  useLayoutEffect(() => {
    const el = root.current;
    if (el === null) return undefined;
    const measure = (): void => {
      const r = el.getBoundingClientRect();
      setSize((cur) => (cur.width === r.width && cur.height === r.height ? cur : { width: r.width, height: r.height }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => {
        window.removeEventListener('resize', measure);
      };
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    if (contentSize !== null) {
      setIntrinsic(contentSize);
      return undefined;
    }
    if (video === null) return undefined;
    const read = (): void => {
      setIntrinsic(video.videoWidth > 0 && video.videoHeight > 0 ? { width: video.videoWidth, height: video.videoHeight } : null);
    };
    read();
    // the sharer resizes the shared window: the picture changes size without a new stream
    video.addEventListener('loadedmetadata', read);
    video.addEventListener('resize', read);
    return () => {
      video.removeEventListener('loadedmetadata', read);
      video.removeEventListener('resize', read);
    };
  }, [video, contentSize]);

  // ---- painting --------------------------------------------------------------------------------------------------------------
  const theme = useCallback((): Theme => ({ accent: root.current === null ? FALLBACK_ACCENT : token(root.current, '--accent-primary', FALLBACK_ACCENT) }), []);

  const paint = useCallback((): void => {
    const c = canvas.current;
    const r = rectRef.current;
    const ctx = c?.getContext('2d') ?? null;
    if (c === null || ctx === null) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(sizeRef.current.width));
    const h = Math.max(1, Math.round(sizeRef.current.height));
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (r === null || hiddenRef.current) return;
    drawAnnotations(ctx, viewRef.current, r, { theme: theme(), now: api.now(), preview: gesture.current?.g.preview() ?? NO_PREVIEW, selected: selectedRef.current });
  }, [api, theme]);
  /** One repaint per animation frame; it keeps going while something fades or a gesture shows a ghost. */
  const requestPaint = useCallback((): void => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      paint();
      if (viewRef.current.animating || (gesture.current !== null && gesture.current.g.preview() !== NO_PREVIEW)) requestPaint();
    });
  }, [paint]);

  useEffect(() => {
    requestPaint();
  }, [view, rect, selected, hidden, size, requestPaint]);

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    },
    [],
  );

  // ---- gestures --------------------------------------------------------------------------------------------------------------
  const failed = useCallback(
    (code: string): void => {
      uiStore.getState().toast('error', translateError(code));
    },
    [translateError],
  );

  const measureCtx = useRef<CanvasRenderingContext2D | null>(null);
  const measure = useCallback((text: string, font: string): number => {
    measureCtx.current ??= document.createElement('canvas').getContext('2d');
    const m = measureCtx.current;
    if (m === null) return text.length * 8;
    m.font = font;
    return m.measureText(text).width;
  }, []);

  const gestureContext = useCallback(
    (): GestureContext => ({
      api,
      owner,
      brush: { color, width: WIDTHS[width] },
      view: () => viewRef.current,
      rect: () => rectRef.current ?? { x: 0, y: 0, width: 1, height: 1 },
      measure,
      select: (id) => {
        setSelected(id);
        selectedRef.current = id;
      },
      selected: () => selectedRef.current,
      openText: (at) => {
        setEditor({ at });
      },
      failed,
    }),
    [api, owner, color, width, measure, failed],
  );

  const pointOf = (e: PointerEvent): Pt | null => {
    const r = rectRef.current;
    const el = surface.current;
    if (r === null || el === null) return null;
    // ONE frame of reference: the surface is placed on the content rectangle (CSS `--ae-ann-*`), so what the pointer is over, relative to
    // the surface, is already relative to the picture. The bars of the letterbox are NOT subtracted a second time.
    const b = el.getBoundingClientRect();
    return annotateGeometry.normalizeClamped({ x: e.clientX - b.left, y: e.clientY - b.top }, { x: 0, y: 0, width: r.width, height: r.height });
  };

  const endGesture = useCallback((): void => {
    gesture.current = null;
    requestPaint();
  }, [requestPaint]);

  const onDown = (e: PointerEvent): void => {
    const el = surface.current;
    if (el === null || !active || hidden || gesture.current !== null || (e.pointerType === 'mouse' && e.button !== 0)) return;
    el.focus({ preventScroll: true });
    const p = pointOf(e);
    if (p === null) return;
    const drawing = tool !== 'select' && tool !== 'eraser';
    if (drawing && !canDraw) {
      failed('annotate.forbidden');
      return;
    }
    const g = startGesture(tool, gestureContext(), p);
    if (g === null) {
      failed(api.canDraw(owner) ? 'annotate.not_sharing' : 'annotate.forbidden');
      return;
    }
    el.setPointerCapture(e.pointerId);
    gesture.current = { g, pointer: e.pointerId, tool };
    requestPaint();
  };

  const onMove = (e: PointerEvent): void => {
    const cur = gesture.current;
    if (cur?.pointer !== e.pointerId) return;
    const p = pointOf(e);
    if (p !== null) cur.g.move(p);
    requestPaint();
  };

  const onUp = (e: PointerEvent): void => {
    const cur = gesture.current;
    if (cur?.pointer !== e.pointerId) return;
    const p = pointOf(e);
    gesture.current = null;
    const el = surface.current;
    if (el?.hasPointerCapture(e.pointerId) === true) el.releasePointerCapture(e.pointerId);
    // the ghost stays until the command is settled: the request has already changed the picture (optimistic)
    if (p === null) {
      cur.g.cancel();
      endGesture();
      return;
    }
    void cur.g.end(p).finally(endGesture);
  };

  const onCancel = (e: PointerEvent): void => {
    const cur = gesture.current;
    if (cur?.pointer !== e.pointerId) return;
    cur.g.cancel();
    endGesture();
  };

  // the permission is revoked, or the mode is left, in the middle of a stroke: the stroke ends and the user is told
  const wasAllowed = useRef(canDraw);
  useEffect(() => {
    if (wasAllowed.current && !canDraw) {
      const cur = gesture.current;
      if (cur !== null && cur.tool !== 'select' && cur.tool !== 'eraser') {
        cur.g.cancel();
        gesture.current = null;
        api.cancelStrokes();
        uiStore.getState().toast('warn', t('The presenter turned annotations off.', { ns: 'toasts' }));
        announce(t('The presenter turned annotations off.', { ns: 'toasts' }), 'assertive');
        requestPaint();
      }
    }
    wasAllowed.current = canDraw;
  }, [canDraw, api, t, requestPaint]);

  useEffect(
    () => () => {
      gesture.current?.g.cancel();
      gesture.current = null;
    },
    [],
  );

  // the mode ends: no gesture, no editor, nothing selected
  useEffect(() => {
    if (active) return;
    gesture.current?.g.cancel();
    gesture.current = null;
    setEditor(null);
    setSelected(null);
  }, [active]);

  // the selected annotation is gone (erased, cleared, the screen stopped)
  useEffect(() => {
    if (selected !== null && !view.shapes.some((s) => s.id === selected) && !view.texts.some((x) => x.id === selected)) setSelected(null);
  }, [view, selected]);

  // ---- commands --------------------------------------------------------------------------------------------------------------
  const report = useCallback(
    (p: Promise<{ ok: boolean; code?: string }>): void => {
      void p.then((r) => {
        if (!r.ok && r.code !== undefined) failed(r.code);
      });
    },
    [failed],
  );

  const stop = useCallback((): void => {
    collabStore.getState().setAnnotate({ active: false, ownerPeerId: null });
  }, []);

  const editable = view.shapes.filter((s) => api.canEdit(owner, s.id)).map((s) => s.id).concat(view.texts.filter((x) => api.canEdit(owner, x.id)).map((x) => x.id));

  const selectNext = (): void => {
    if (editable.length === 0) return;
    const at = selected === null ? -1 : editable.indexOf(selected);
    const id = editable[(at + 1) % editable.length] ?? null;
    setSelected(id);
    const label = view.texts.find((x) => x.id === id)?.body.text;
    announce(label !== undefined ? t('Selected text: {{text}}', { ns: 'labels', vars: { text: label } }) : t('Annotation selected', { ns: 'labels' }));
  };

  const nudge = (dx: number, dy: number): void => {
    const s = view.shapes.find((x) => x.id === selected);
    const x = view.texts.find((x2) => x2.id === selected);
    if (s !== undefined && api.canEdit(owner, s.id)) {
      const d = clampDelta(s.points, dx, dy);
      report(api.moveShape(owner, s.id, translate(s.points, d.x, d.y)));
    } else if (x !== undefined && api.canEdit(owner, x.id)) {
      const d = clampDelta([{ x: x.body.x, y: x.body.y }], dx, dy);
      report(api.moveText(owner, x.id, { x: x.body.x + d.x, y: x.body.y + d.y }));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!active) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z' && !e.shiftKey) {
      e.preventDefault();
      report(api.undo(owner));
    } else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) {
      e.preventDefault();
      report(api.redo(owner));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (selected !== null) setSelected(null);
      else stop();
    } else if (selected !== null && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault();
      const isText = view.texts.some((x) => x.id === selected);
      report(isText ? api.deleteText(owner, selected) : api.deleteShape(owner, selected));
    } else if (selected !== null && e.key === 'Enter') {
      const item = view.texts.find((x) => x.id === selected);
      if (item !== undefined) {
        e.preventDefault();
        setEditor({ edit: item });
      }
    } else if (selected !== null && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = e.shiftKey ? NUDGE * 5 : NUDGE;
      nudge(e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0);
    }
  };

  const clearAll = (): void => {
    report(api.clearShapes(owner));
    if (api.isOwner(owner)) report(api.clearTexts(owner));
    announce(t('Annotations cleared. Undo with Ctrl+Z.', { ns: 'toasts' }));
  };

  // The gestures of the surface are NATIVE listeners, not React props. The tile listens natively too (`useTouchZoom`: pan, pinch, ctrl+wheel
  // on the element of the tile), and React delegates to the root, after the tile: a `stopPropagation` of a React handler comes too late. A
  // native listener on the surface runs first and keeps the pointer and the wheel for the drawing; the zoom of the tile is also kept at 1
  // while the mode is on (`AnnotateTileOverlay`), so what is under the pointer is the picture the coordinates are normalised on.
  const handlers = useRef({ onDown, onMove, onUp, onCancel });
  useEffect(() => {
    handlers.current = { onDown, onMove, onUp, onCancel };
  });
  const surfaceOn = active && rect !== null && !hidden;
  useEffect(() => {
    const el = surface.current;
    if (el === null) return undefined;
    const own = (run: (e: PointerEvent) => void) => (e: Event): void => {
      e.stopPropagation();
      run(e as PointerEvent);
    };
    const listeners: [string, (e: Event) => void][] = [
      ['pointerdown', own((e) => { handlers.current.onDown(e); })],
      ['pointermove', own((e) => { handlers.current.onMove(e); })],
      ['pointerup', own((e) => { handlers.current.onUp(e); })],
      ['pointercancel', own((e) => { handlers.current.onCancel(e); })],
      ['lostpointercapture', own((e) => { handlers.current.onCancel(e); })],
      [
        'wheel',
        (e) => {
          e.stopPropagation();
          if ((e as WheelEvent).ctrlKey) e.preventDefault(); // the browser would zoom the page: the tile's own zoom is off while annotating
        },
      ],
    ];
    for (const [name, fn] of listeners) el.addEventListener(name, fn, name === 'wheel' ? { passive: false } : undefined);
    return () => {
      for (const [name, fn] of listeners) el.removeEventListener(name, fn);
    };
  }, [surfaceOn]);

  const surfaceRect = rect;
  useLayoutEffect(() => {
    const el = surface.current;
    if (el === null) return;
    const r = surfaceRect;
    el.style.setProperty('--ae-ann-x', `${String(Math.round(r?.x ?? 0))}px`);
    el.style.setProperty('--ae-ann-y', `${String(Math.round(r?.y ?? 0))}px`);
    el.style.setProperty('--ae-ann-w', r === null ? '0px' : `${String(Math.round(r.width))}px`);
    el.style.setProperty('--ae-ann-h', r === null ? '0px' : `${String(Math.round(r.height))}px`);
  }, [surfaceRect, active]);

  const listed = view.texts.slice(0, 200);
  const label = t('Annotations on the shared screen', { ns: 'labels' });

  return (
    <div ref={root} className="ae-annotate" data-active={active ? 'true' : 'false'} role="group" aria-label={label}>
      <canvas ref={canvas} className="ae-annotate__canvas" aria-hidden="true" />
      {surfaceOn && (
        <div
          ref={surface}
          className="ae-annotate__surface"
          data-tool={tool}
          data-pointer-ready={canDraw || tool === 'select' || tool === 'eraser' ? 'true' : 'false'}
          tabIndex={0}
          role="application"
          aria-label={t('Annotation surface. Draw with the pointer; Ctrl+Z undoes, Escape leaves.', { ns: 'labels' })}
          onKeyDown={onKeyDown}
        />
      )}
      {listed.length > 0 && (
        <ul className="ae-annotate__texts" aria-label={t('Text annotations', { ns: 'labels' })}>
          {listed.map((x) => (
            <li key={x.id}>{x.body.text}</li>
          ))}
        </ul>
      )}
      {active && (
        <AnnotateToolbar
          api={api}
          owner={owner}
          view={view}
          tool={tool}
          onTool={(next) => {
            setTool(next);
            if (next !== 'select') setSelected(null);
          }}
          color={color}
          onColor={setColor}
          width={width}
          onWidth={setWidth}
          hidden={hidden}
          onHidden={setHidden}
          canDraw={canDraw}
          onClear={clearAll}
          onUndo={() => {
            report(api.undo(owner));
          }}
          onRedo={() => {
            report(api.redo(owner));
          }}
          onSelectNext={selectNext}
          onClose={stop}
          onAllowed={(allowed) => {
            report(api.setAllowed(owner, allowed));
          }}
          exportProps={{
            video,
            theme,
            background: () => (root.current === null ? FALLBACK_BACKGROUND : token(root.current, '--bg-surface', FALLBACK_BACKGROUND)),
          }}
        />
      )}
      {active && editor !== null && rect !== null && (
        <TextTool
          api={api}
          owner={owner}
          rect={rect}
          container={size}
          color={color}
          {...(editor.at !== undefined ? { at: editor.at } : {})}
          {...(editor.edit !== undefined ? { edit: editor.edit } : {})}
          onClose={() => {
            setEditor(null);
            surface.current?.focus({ preventScroll: true });
          }}
          onFailed={failed}
        />
      )}
    </div>
  );
}

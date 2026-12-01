import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';

import type { WhiteboardApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { BOARD_HEIGHT, BOARD_WIDTH, DEFAULT_STYLE } from './constants';
import { WhiteboardController, type ControllerNotice, type ControllerState } from './controller';
import type { FabricLike } from './fabricTypes';
import { dropPayload, fitScale, GRID_STEP, gridLineColor, type DropPayload } from './geometry';
import { browserImages, type ImageService } from './images';
import { loadFabric } from './loadFabric';
import { Pointers } from './Pointers';

export interface CanvasProps {
  api: WhiteboardApi;
  readOnly: boolean;
  /** The board colour (`#rrggbb`) or `null` for the default. */
  background: string | null;
  grid: boolean;
  /** Called with the controller once Fabric has loaded and again with `null` when it is disposed. */
  onController: (controller: WhiteboardController | null) => void;
  onNotice: (notice: ControllerNotice) => void;
  onDrop: (payload: NonNullable<DropPayload>) => void;
  /** Tests inject a fake Fabric. */
  loadFabric?: () => Promise<FabricLike>;
  images?: ImageService;
}

const IDLE: ControllerState = { tool: 'select', style: DEFAULT_STYLE, canUndo: false, canRedo: false, selection: 'none', readOnly: false, scale: 1, hover: null };
const NO_SUBSCRIBE = (): (() => void) => () => undefined;

/** The controller's state for rendering; a stable idle state until the controller exists. */
export function useControllerState(controller: WhiteboardController | null): ControllerState {
  const subscribe = controller ? controller.subscribe : NO_SUBSCRIBE;
  const get = controller ? controller.getState : () => IDLE;
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * The drawing surface: a fixed logical board (1920 x 1080) scaled to the space it has and centred, with the grid, the pointers
 * of the others and the author label above it. Fabric loads on demand (its own chunk) and the controller is created when it
 * has; everything it holds (canvas, listeners, timers, the subscription to the model) goes at unmount.
 */
export function Canvas({ api, readOnly, background, grid, onController, onNotice, onDrop, loadFabric: load = loadFabric, images = browserImages }: CanvasProps) {
  const { t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const [controller, setController] = useState<WhiteboardController | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const initial = useRef({ readOnly, background });
  const notice = useRef(onNotice);
  const report = useRef(onController);
  useEffect(() => {
    notice.current = onNotice;
    report.current = onController;
  });
  const state = useControllerState(controller);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let cancelled = false;
    let made: WhiteboardController | null = null;
    setFailed(false);
    load().then(
      (fabric) => {
        if (cancelled) return;
        // Fabric moves the element into a wrapper of its own: the host is ours alone, React never renders into it
        const element = document.createElement('canvas');
        host.appendChild(element);
        made = new WhiteboardController({
          canvasElement: element,
          fabric,
          api,
          images,
          notify: (n) => {
            notice.current(n);
          },
          readOnly: initial.current.readOnly,
          backgroundColor: initial.current.background,
        });
        setController(made);
        report.current(made);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      made?.dispose();
      host.replaceChildren();
      setController(null);
      report.current(null);
    };
  }, [api, load, images, attempt]);

  // the board follows the space it has
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || !controller) return undefined;
    const apply = (width: number, height: number): void => {
      controller.fit(width, height);
    };
    const box = stage.getBoundingClientRect();
    apply(box.width, box.height);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) apply(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(stage);
    return () => {
      observer.disconnect();
    };
  }, [controller]);

  useEffect(() => {
    controller?.setReadOnly(readOnly);
  }, [controller, readOnly]);
  useEffect(() => {
    controller?.setBackground(background);
  }, [controller, background]);

  // sizes and the grid reach the CSS as custom properties (CSSOM, not an inline style attribute)
  const scale = controller ? state.scale : fitScale(0, 0);
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!board) return;
    board.style.setProperty('--ae-wb-width', `${String(Math.round(BOARD_WIDTH * scale))}px`);
    board.style.setProperty('--ae-wb-height', `${String(Math.round(BOARD_HEIGHT * scale))}px`);
    board.style.setProperty('--ae-wb-grid-step', `${String(GRID_STEP * scale)}px`);
    board.style.setProperty('--ae-wb-grid-line', gridLineColor(background));
  }, [scale, background]);
  const labelRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el || !state.hover) return;
      el.style.setProperty('--ae-wb-x', `${String(state.hover.left)}px`);
      el.style.setProperty('--ae-wb-y', `${String(state.hover.top)}px`);
    },
    [state.hover],
  );

  const accepts = (e: DragEvent): boolean => e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/uri-list');
  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = readOnly ? 'none' : 'copy';
  };
  const onDropEvent = (e: DragEvent<HTMLDivElement>): void => {
    if (!accepts(e)) return;
    // always claim the drop: the browser must not open the file in this tab (an unlocked or a locked board alike); a locked board answers in `Whiteboard`
    e.preventDefault();
    const payload = dropPayload(e.dataTransfer);
    if (payload) onDrop(payload);
  };

  return (
    <div ref={stageRef} className="ae-wb__stage" onDragOver={onDragOver} onDrop={onDropEvent}>
      {failed && (
        <div role="alert" className="ae-wb__notice ae-wb__notice--error">
          <p>{t('The whiteboard could not be loaded.', { ns: 'labels' })}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setAttempt((n) => n + 1);
            }}
          >
            {t('Try again', { ns: 'buttons' })}
          </Button>
        </div>
      )}
      <div
        ref={boardRef}
        className="ae-wb__board"
        data-grid={grid ? 'on' : 'off'}
        data-readonly={readOnly ? 'true' : 'false'}
        onPointerLeave={() => {
          controller?.pointerLeft();
        }}
      >
        <div ref={hostRef} className="ae-wb__canvas" />
        {grid && <div className="ae-wb__grid" aria-hidden="true" />}
        <Pointers api={api} scale={scale} />
        {state.hover && (
          <div ref={labelRef} className="ae-wb__author" aria-hidden="true">
            {state.hover.text}
          </div>
        )}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { getMediaTools, getWhiteboard, type WbResult, type WhiteboardApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { Canvas, useControllerState } from './Canvas';
import type { ControllerNotice, ImportOutcome, WhiteboardController } from './controller';
import type { FabricLike } from './fabricTypes';
import type { DropPayload } from './geometry';
import { ImportDialog } from './ImportDialog';
import type { ImageService } from './images';
import { isPdfFile, type PdfLoader } from './pdf';
import { ShortcutHelp, Shortcuts } from './Shortcuts';
import type { BoardAction } from './keymap';
import { Toolbar, type RoomActions, type ToolbarCommands } from './Toolbar';

export interface WhiteboardProps {
  /** The board model; default: the room's (`getWhiteboard()`). */
  api?: WhiteboardApi;
  /** Test seams. */
  loadFabric?: () => Promise<FabricLike>;
  images?: ImageService;
  pdf?: PdfLoader;
}

/** Below this width of the board the less used toolbar actions move into a menu. */
const COMPACT_BELOW_PX = 760;

const LOCKED_TOAST_CODES = new Set(['wb.locked']);

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setWidth(Math.round(el.getBoundingClientRect().width));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [ref]);
  return width;
}

/**
 * The whiteboard of the room (Instrumenta opens it for everybody with `wb.action open`; the presenter closes it the same way).
 * Renders nothing while the board is closed, so everything it holds is released with it. Self-sufficient: it reads the stores
 * (`collabStore.whiteboard`, the local role) and the board model, and mounts wherever the room puts it (it fills its container).
 */
export function Whiteboard(props: WhiteboardProps) {
  const open = useCollabStore((s) => s.whiteboard.open);
  return open ? <OpenBoard {...props} /> : null;
}

function OpenBoard({ api: provided, loadFabric, images, pdf }: WhiteboardProps) {
  const { t, translateError } = useI18n();
  const api = provided ?? getWhiteboard();
  const wb = useCollabStore((s) => s.whiteboard);
  const role = useRoomStore((s) => s.role);
  const presenter = role === 'host' || role === 'presenter';
  const readOnly = wb.locked && !presenter;
  const rootRef = useRef<HTMLElement>(null);
  const width = useWidth(rootRef);
  const [controller, setController] = useState<WhiteboardController | null>(null);
  const state = useControllerState(controller);
  const [grid, setGrid] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [dropFile, setDropFile] = useState<File | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const tools = getMediaTools().fullscreen;
  const fullscreenEl = useSyncExternalStore((cb) => tools.subscribe(cb), () => tools.current(), () => tools.current());
  const fullscreen = fullscreenEl !== null && fullscreenEl === rootRef.current;

  const refuse = useCallback(
    (code: string): void => {
      toastQueue.push({ kind: LOCKED_TOAST_CODES.has(code) ? 'warning' : 'error', message: translateError(code) });
    },
    [translateError],
  );
  const report = useCallback(
    (result: WbResult): void => {
      if (!result.ok) refuse(result.code);
    },
    [refuse],
  );
  const onNotice = useCallback(
    (n: ControllerNotice): void => {
      if (n.kind === 'rejected') refuse(n.code);
    },
    [refuse],
  );

  // ---- room actions (presenter) -----------------------------------------------------------------------------------
  const roomActions = useMemo<RoomActions | null>(() => {
    if (!presenter) return null;
    const send = (action: Parameters<WhiteboardApi['action']>[0]): void => {
      void api.action(action).then(report);
    };
    return {
      undo: () => { send({ action: 'undo' }); },
      redo: () => { send({ action: 'redo' }); },
      clear: () => { setConfirmClear(true); },
      toggleLock: () => {
        send({ action: wb.locked ? 'unlock' : 'lock' });
        announce(wb.locked ? t('Whiteboard unlocked', { ns: 'toasts' }) : t('Whiteboard locked', { ns: 'toasts' }));
      },
      toggleNames: () => { send({ action: 'participant_names', enabled: !wb.participantNames }); },
      setBackground: (color) => { send({ action: 'bgcolor', color }); },
      close: () => { send({ action: 'close' }); },
    };
  }, [api, presenter, report, t, wb.locked, wb.participantNames]);

  // ---- commands ---------------------------------------------------------------------------------------------------
  const outcomeOf = useCallback(
    (o: ImportOutcome): ImportOutcome => {
      if (!o.ok && o.reason === 'locked') refuse('wb.locked');
      return o;
    },
    [refuse],
  );
  const noController: ImportOutcome = { ok: false, reason: 'load_failed' };
  const savePng = useCallback((): void => {
    if (!controller) return;
    void controller.exportPng().then((blob) => {
      if (blob === null) {
        toastQueue.push({ kind: 'error', message: t('The board could not be saved as an image.', { ns: 'toasts' }) });
        return;
      }
      getMediaTools().snapshot.download(blob, `aedes-whiteboard-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    });
  }, [controller, t]);
  const toggleFullscreen = useCallback((): void => {
    void getMediaTools().fullscreen.toggle(rootRef.current);
  }, []);

  const commands = useMemo<ToolbarCommands | null>(() => {
    if (!controller) return null;
    return {
      setTool: (id) => { controller.setTool(id); },
      setStyle: (c) => { controller.setStyle(c); },
      undo: () => { void controller.undo(); },
      redo: () => { void controller.redo(); },
      group: () => { void controller.group(); },
      ungroup: () => { void controller.ungroup(); },
      clone: () => { void controller.clone(); },
      remove: () => { void controller.deleteSelected(); },
      openImport: () => { setImportOpen(true); },
      toggleGrid: () => { setGrid((g) => !g); },
      savePng,
      toggleFullscreen,
      showHelp: () => { setHelpOpen(true); },
    };
  }, [controller, savePng, toggleFullscreen]);

  const latest = useRef({ controller, state, readOnly });
  useEffect(() => {
    latest.current = { controller, state, readOnly };
  });
  /** One entry for the keyboard: what a key does is what the toolbar button does (and a locked board refuses both). */
  const runKey = useCallback(
    (action: BoardAction): boolean => {
      const { controller: c, state: s, readOnly: locked } = latest.current;
      if (!c) return false;
      if (action.kind === 'tool') return c.setTool(action.tool);
      switch (action.command) {
        case 'help':
          setHelpOpen(true);
          return true;
        case 'grid':
          setGrid((g) => !g);
          return true;
        case 'save':
          savePng();
          return true;
        case 'escape':
          if (locked) return false;
          c.escape();
          return true;
        case 'image':
          if (locked) return false;
          setImportOpen(true);
          return true;
        case 'undo':
          if (locked || !s.canUndo) return false;
          void c.undo();
          return true;
        case 'redo':
          if (locked || !s.canRedo) return false;
          void c.redo();
          return true;
        case 'group':
          if (locked || s.selection !== 'many') return false;
          void c.group();
          return true;
        case 'ungroup':
          if (locked || s.selection !== 'group') return false;
          void c.ungroup();
          return true;
        case 'clone':
          if (locked || s.selection === 'none') return false;
          void c.clone();
          return true;
        case 'delete':
          if (locked || s.selection === 'none') return false;
          void c.deleteSelected();
          return true;
      }
    },
    [savePng],
  );

  const onDrop = useCallback(
    (payload: NonNullable<DropPayload>): void => {
      if (!controller) return;
      if (readOnly) {
        refuse('wb.locked');
        return;
      }
      if (payload.kind === 'file' && isPdfFile(payload.file)) {
        setDropFile(payload.file);
        setImportOpen(true);
        return;
      }
      const done = payload.kind === 'file' ? controller.addImageFile(payload.file) : controller.addImageUrl(payload.url);
      void done.then((o) => {
        if (!outcomeOf(o).ok) toastQueue.push({ kind: 'error', message: t('That could not be added to the whiteboard.', { ns: 'toasts' }) });
      });
    },
    [controller, outcomeOf, readOnly, refuse, t],
  );

  const closeImport = useCallback(() => {
    setImportOpen(false);
    setDropFile(null);
  }, []);

  return (
    <section ref={rootRef} className="ae-wb" aria-label={t('Whiteboard', { ns: 'labels' })} data-readonly={readOnly ? 'true' : 'false'} data-fullscreen={fullscreen ? 'true' : 'false'}>
      {commands ? (
        <Toolbar
          state={state}
          commands={commands}
          roomActions={roomActions}
          room={{ locked: wb.locked, participantNames: wb.participantNames, bg: wb.bg }}
          view={{ grid, fullscreen, fullscreenSupported: tools.isSupported(rootRef.current) }}
          compact={width > 0 && width < COMPACT_BELOW_PX}
        />
      ) : (
        <div className="ae-wb__toolbar ae-wb__toolbar--loading" role="status">
          {t('Loading the whiteboard…', { ns: 'labels' })}
        </div>
      )}

      {readOnly && (
        <p role="status" className="ae-wb__notice ae-wb__notice--lock">
          {t('The board is locked: only presenters can draw.', { ns: 'labels' })}
        </p>
      )}
      {wb.sync === 'loading' && (
        <p role="status" className="ae-wb__notice">
          {t('Loading the whiteboard…', { ns: 'labels' })}
        </p>
      )}
      {wb.sync === 'error' && (
        <div role="alert" className="ae-wb__notice ae-wb__notice--error">
          <span>{t('The whiteboard could not be synchronised.', { ns: 'labels' })}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              api.requestSnapshot();
            }}
          >
            {t('Try again', { ns: 'buttons' })}
          </Button>
        </div>
      )}
      {wb.unreadable > 0 && (
        <p role="status" className="ae-wb__notice">
          {t('Items that cannot be shown (protected with another key): {{n}}', { ns: 'labels', vars: { n: wb.unreadable } })}
        </p>
      )}

      <Canvas api={api} readOnly={readOnly} background={wb.bg} grid={grid} onController={setController} onNotice={onNotice} onDrop={onDrop} {...(loadFabric ? { loadFabric } : {})} {...(images ? { images } : {})} />

      <Shortcuts active run={runKey} />
      <ShortcutHelp
        open={helpOpen}
        onClose={() => {
          setHelpOpen(false);
        }}
      />
      <ImportDialog
        open={importOpen}
        onClose={closeImport}
        onImageFile={(f, current) => (controller ? controller.addImageFile(f, current).then(outcomeOf) : Promise.resolve(noController))}
        onImageUrl={(u, current) => (controller ? controller.addImageUrl(u, current).then(outcomeOf) : Promise.resolve(noController))}
        onPdfPage={(src, current) => (controller ? controller.addImageData(src, current).then(outcomeOf) : Promise.resolve(noController))}
        initialFile={dropFile}
        {...(pdf ? { pdf } : {})}
      />
      <ClearConfirm
        open={confirmClear}
        onCancel={() => {
          setConfirmClear(false);
        }}
        onConfirm={() => {
          setConfirmClear(false);
          void api.action({ action: 'clear' }).then(report);
          announce(t('Whiteboard cleared', { ns: 'toasts' }));
        }}
      />
    </section>
  );
}

function ClearConfirm({ open, onCancel, onConfirm }: { open: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      role="alertdialog"
      size="sm"
      title={t('Clear the whiteboard?', { ns: 'dialogs' })}
      description={t('Everything on the board is removed for everyone. Presenters can undo it for the room.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={onCancel}
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button ref={cancelRef} variant="secondary" onClick={onCancel}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {t('Clear', { ns: 'buttons' })}
          </Button>
        </>
      }
    />
  );
}

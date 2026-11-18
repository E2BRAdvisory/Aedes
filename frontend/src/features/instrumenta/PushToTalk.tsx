import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';

import { createInputController, type InputController } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useSettingsStore } from '../../store/settingsStore';
import { Button, Dialog } from '../../ui';
import { useDockShortcuts, type DockShortcutOptions } from './useDockShortcuts';

const InputContext = createContext<InputController | null>(null);

export interface PushToTalkProps extends DockShortcutOptions {
  children?: ReactNode;
}

/**
 * Owner of the keyboard layer of the room: letter shortcuts, push-to-talk (space bar held, long press on the
 * microphone button) and their release paths. Mount it once around the dock. The controller is created on mount and
 * disposed on unmount (which releases a held key, so no microphone stays open), and follows the settings: `shortcuts`,
 * `disabledShortcuts`, `pushToTalk`. Unmount policy: the engine's gate keeps following the PERSISTED setting (it is not
 * switched off on unmount, which would open a microphone nobody asked to open); the next mount re-applies the setting
 * (`setEnabled` at creation), so the gate is never stale and never left muted for good. `leave` (`x`) always asks
 * for confirmation here, whatever `extra.leave` does.
 */
export function PushToTalk({ children, buttons, extra }: PushToTalkProps) {
  const shortcuts = useSettingsStore((s) => s.shortcuts);
  const disabled = useSettingsStore((s) => s.disabledShortcuts);
  const ptt = useSettingsStore((s) => s.pushToTalk);
  const { t } = useI18n();
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const askLeave = useCallback((confirmed: () => void): void => {
    setPendingLeave(() => confirmed);
  }, []);
  const handlers = useDockShortcuts({ ...(buttons ? { buttons } : {}), ...(extra ? { extra } : {}), askLeave });
  const [controller, setController] = useState<InputController | null>(null);

  useEffect(() => {
    const created = createInputController();
    setController(created);
    return () => {
      created.dispose();
      setController(null);
    };
  }, []);
  useEffect(() => {
    controller?.setHandlers(handlers);
  }, [controller, handlers]);
  useEffect(() => {
    controller?.setEnabled(shortcuts);
  }, [controller, shortcuts]);
  useEffect(() => {
    controller?.setDisabledActions(disabled);
  }, [controller, disabled]);
  useEffect(() => {
    controller?.setPushToTalk(ptt);
  }, [controller, ptt]);

  return (
    <InputContext value={controller}>
      {children}
      <Dialog
        open={pendingLeave !== null}
        onClose={() => {
          setPendingLeave(null);
        }}
        role="alertdialog"
        size="sm"
        closeLabel={t('Close', { ns: 'buttons' })}
        title={t('Leave the room?', { ns: 'dialogs' })}
        description={t('You can join again with the same link.', { ns: 'dialogs' })}
        initialFocusRef={cancelRef}
        footer={
          <>
            <Button
              ref={cancelRef}
              variant="ghost"
              onClick={() => {
                setPendingLeave(null);
              }}
            >
              {t('Cancel', { ns: 'buttons' })}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const go = pendingLeave;
                setPendingLeave(null);
                go?.();
              }}
            >
              {t('Leave', { ns: 'buttons' })}
            </Button>
          </>
        }
      />
    </InputContext>
  );
}

export interface PushToTalkButtonProps {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  /** True once after a long press: the click that follows must not toggle the mute. */
  consumeClick: () => boolean;
}

const INERT: PushToTalkButtonProps = {
  onPointerDown: () => undefined,
  onContextMenu: () => undefined,
  consumeClick: () => false,
};

/** Pointer handlers for the microphone button (long press = push-to-talk). Inert without a `PushToTalk` ancestor. */
export function usePushToTalkButton(): PushToTalkButtonProps {
  const controller = useContext(InputContext);
  return useMemo(
    () =>
      controller === null
        ? INERT
        : {
            onPointerDown: (event) => {
              controller.pointerDown({ button: event.button, pointerId: event.pointerId });
            },
            onContextMenu: (event) => {
              if (controller.suppressContextMenu()) event.preventDefault();
            },
            consumeClick: () => controller.consumeClick(),
          },
    [controller],
  );
}

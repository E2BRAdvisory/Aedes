import { useEffect, useMemo, useRef } from 'react';

import type { ShortcutHandlers } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { useCamControl, useHandControl, useMediaSupport, useMicControl, useScreenControl } from './controls';
import { mediaStore } from '../../store/mediaStore';
import { uiStore } from '../../store/uiStore';

const gateEnabled = (): boolean => mediaStore.getState().ptt.enabled;

export interface DockShortcutOptions {
  /** Same button flags as the dock: a hidden control has no shortcut. */
  buttons?: Readonly<Record<string, boolean | undefined>>;
  /** Actions of the other zones (`settings`, `leave`, `record`, `emoji`, `shortcuts`, `whiteboard`, `editor`); omit what is unavailable. */
  extra?: ShortcutHandlers;
  /**
   * Confirmation gate of the `leave` shortcut: called with the real exit, which must run only if the user confirms.
   * Without it the shortcut layer exposes no `leave` at all, whatever `extra.leave` is (a key never leaves unasked).
   */
  askLeave?: (confirmed: () => void) => void;
}

/**
 * Handlers of the shortcut registry for the dock controls. They go through the very same hooks as the buttons (same
 * optimistic state, same in-flight guard per control), so a key press during a running command is ignored like a
 * second click. The result of a key press is announced politely: the user did not look at the button.
 */
export function useDockShortcuts({ buttons = {}, extra, askLeave }: DockShortcutOptions): ShortcutHandlers {
  const { t } = useI18n();
  const support = useMediaSupport();
  const mic = useMicControl();
  const cam = useCamControl();
  const screen = useScreenControl();
  const hand = useHandControl();
  const say = {
    micOn: t('Microphone on', { ns: 'toasts' }),
    micOff: t('Microphone off', { ns: 'toasts' }),
    camOn: t('Camera on', { ns: 'toasts' }),
    camOff: t('Camera off', { ns: 'toasts' }),
    handUp: t('Hand raised', { ns: 'toasts' }),
    handDown: t('Hand lowered', { ns: 'toasts' }),
    pttReady: t('Push-to-talk: hold space to talk', { ns: 'toasts' }),
    muted: t('Microphone muted', { ns: 'toasts' }),
  };
  const live = useRef({ mic, cam, screen, hand, say });
  useEffect(() => {
    live.current = { mic, cam, screen, hand, say };
  });

  const micOn = buttons['mic'] !== false;
  const camOn = buttons['cam'] !== false;
  const screenOn = buttons['screen'] !== false && support.screen;
  const handOn = buttons['hand'] !== false;
  const chatOn = buttons['chat'] !== false;

  return useMemo<ShortcutHandlers>(() => {
    const out: Record<string, ShortcutHandlers[string]> = { ...extra };
    if (micOn)
      out['mic'] = () => {
        const { mic: m, say: words } = live.current;
        if (m.busy) return;
        if (gateEnabled()) announce(m.on ? words.muted : words.pttReady);
        else announce(m.on ? words.micOff : words.micOn);
        m.toggle();
      };
    if (camOn)
      out['cam'] = () => {
        const { cam: c, say: words } = live.current;
        if (c.busy) return;
        announce(c.on ? words.camOff : words.camOn);
        c.toggle();
      };
    if (screenOn)
      out['screen'] = () => {
        live.current.screen.toggle();
      };
    if (handOn)
      out['hand'] = () => {
        const { hand: h, say: words } = live.current;
        if (h.busy) return;
        announce(h.on ? words.handDown : words.handUp);
        h.toggle();
      };
    delete out['leave'];
    const exit = extra?.['leave'];
    if (exit !== undefined && askLeave !== undefined) {
      out['leave'] = () => {
        askLeave(() => {
          void Promise.resolve(exit('down')).catch(() => undefined);
        });
      };
    }
    // P5-T24: the chat button flag also switches the shortcut off
    if (chatOn)
      out['chat'] = () => {
        const ui = uiStore.getState();
        if (ui.tabularium.open && ui.tabularium.tab === 'chat') ui.closeTabularium();
        else ui.openTabularium('chat');
      };
    return out;
  }, [extra, askLeave, micOn, camOn, screenOn, handOn, chatOn]);
}

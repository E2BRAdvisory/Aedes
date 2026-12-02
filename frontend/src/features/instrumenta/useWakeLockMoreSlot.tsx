import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { getMediaTools } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { useRoomStore } from '../../store/roomStore';
import { uiStore, useUIStore } from '../../store/uiStore';
import { SunIcon } from '../../ui';
import type { MoreMenuSlot } from './MoreMenu';

/**
 * The consumer of the screen wake lock (P5-T19, `core/media/wakeLock`), mounted for the life of the room page:
 *  - policy (auto): on a phone-sized screen, while joined and with the own camera off (an audio-only call), the screen is kept on, because
 *    nobody touches it and the call would otherwise end in a locked phone;
 *  - the user (manual): the "Keep screen on" row of the More menu, offered where the browser has the API.
 * The controller re-acquires the lock when the page becomes visible again (the browser drops it when hidden) and is released here on unmount.
 */
export function useWakeLockMoreSlot(): MoreMenuSlot {
  const { t } = useI18n();
  const tools = getMediaTools().wakeLock;
  const subscribe = useCallback((cb: () => void) => tools.subscribe(cb), [tools]);
  const manual = useSyncExternalStore(subscribe, () => tools.isManual());
  const mobile = useUIStore((s) => s.layout.mobile);
  const joined = useRoomStore((s) => s.connection === 'joined');
  const camOn = useMediaStore((s) => s.local.cam.enabled);

  useEffect(() => {
    void tools.setAuto(mobile && joined && !camOn);
  }, [tools, mobile, joined, camOn]);
  // room exit / unmount: no intent is left behind (the sentinel is released, the visibility listener removed)
  useEffect(
    () => () => {
      void tools.setAuto(false);
      void tools.setManual(false);
    },
    [tools],
  );

  const toggle = useCallback(() => {
    const on = !tools.isManual();
    void tools.setManual(on).then(() => {
      const state = tools.getState();
      if (on && (state === 'denied' || state === 'unsupported')) {
        void tools.setManual(false);
        uiStore.getState().toast('warn', t('The screen could not be kept on.', { ns: 'toasts' }));
      }
    });
  }, [tools, t]);

  return useMemo<MoreMenuSlot>(
    () => ({
      id: 'wakeLock',
      label: t('Keep screen on', { ns: 'buttons' }),
      icon: <SunIcon size={16} />,
      pressed: manual,
      visible: tools.isSupported(),
      onSelect: toggle,
    }),
    [t, manual, tools, toggle],
  );
}

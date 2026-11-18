import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { getMediaTools } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { IconButton, MaximizeIcon, MinimizeIcon } from '../../ui';
import { findTileVideo } from './tileVideo';
import type { TileMenuItem } from './TileMenu';

type Translate = ReturnType<typeof useI18n>['t'];

async function toggle(t: Translate, el: HTMLElement | null): Promise<void> {
  const result = await getMediaTools().fullscreen.toggle(el);
  if (!result.ok) {
    uiStore.getState().toast('warn', result.reason === 'unsupported' ? t('Full screen is not available here.', { ns: 'toasts' }) : t('Full screen was refused by the browser.', { ns: 'toasts' }));
  }
}

function subscribe(cb: () => void): () => void {
  return getMediaTools().fullscreen.subscribe(cb);
}
function snapshot(): Element | null {
  return getMediaTools().fullscreen.current();
}

/** Full-screen toggle for the whole app. Absent when the API is missing. The name changes with the state: no `aria-pressed`. */
export function FullscreenAction() {
  const { t } = useI18n();
  const current = useSyncExternalStore(subscribe, snapshot);
  const root = typeof document === 'undefined' ? null : document.documentElement;
  const onClick = useCallback(() => {
    void toggle(t, root);
  }, [t, root]);
  if (!getMediaTools().fullscreen.isSupported(root)) return null;
  const active = current === root;
  return (
    <IconButton
      label={active ? t('Exit full screen', { ns: 'buttons' }) : t('Enter full screen', { ns: 'buttons' })}
      icon={active ? <MinimizeIcon /> : <MaximizeIcon />}
      onClick={onClick}
    />
  );
}

/** Menu entry that plays one tile video full screen (the native player on iOS). Unsupported: a notice. */
export function useTileFullscreenItem(tileId: string): TileMenuItem {
  const { t } = useI18n();
  return useMemo(
    () => ({
      id: `fullscreen:${tileId}`,
      label: t('Full screen', { ns: 'buttons' }),
      onSelect: () => {
        void toggle(t, findTileVideo(tileId));
      },
    }),
    [tileId, t],
  );
}

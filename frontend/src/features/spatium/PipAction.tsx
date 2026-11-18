import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { getMediaTools } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { IconButton, PanelRightIcon } from '../../ui';
import { findTileVideo } from './tileVideo';
import type { TileMenuItem } from './TileMenu';

/** Menu entry that toggles picture-in-picture for one tile video. Without the API it answers with a notice. */
export function useTilePipItem(tileId: string): TileMenuItem {
  const { t } = useI18n();
  return useMemo(
    () => ({
      id: `pip:${tileId}`,
      label: t('Picture-in-picture', { ns: 'buttons' }),
      onSelect: () => {
        void getMediaTools()
          .videoPip.toggle(findTileVideo(tileId))
          .then((result) => {
            if (result.ok) return;
            uiStore.getState().toast('warn', result.reason === 'no-video' ? t('There is no video to float yet.', { ns: 'toasts' }) : t('Picture-in-picture is not available.', { ns: 'toasts' }));
          });
      },
    }),
    [tileId, t],
  );
}

export interface DocumentPipActionProps {
  /** Compact room view, rendered with a portal into the floating window while it is open. */
  children?: ReactNode;
}

/**
 * Document PiP toggle plus the portal of the compact view. Not rendered when the API is missing or the page is
 * embedded. Unmounting closes the window synchronously, so the portal never outlives its owner.
 */
export function DocumentPipAction({ children }: DocumentPipActionProps) {
  const { t } = useI18n();
  const tools = getMediaTools();
  const open = useSyncExternalStore(
    (cb) => getMediaTools().documentPip.subscribe(cb),
    () => getMediaTools().documentPip.isOpen(),
  );
  const container = useSyncExternalStore(
    (cb) => getMediaTools().documentPip.subscribe(cb),
    () => getMediaTools().documentPip.getContainer(),
  );
  useEffect(
    () => () => {
      getMediaTools().documentPip.close();
    },
    [],
  );
  const onClick = useCallback(() => {
    const pip = getMediaTools().documentPip;
    if (pip.isOpen()) {
      pip.close();
      return;
    }
    void pip.open().then((result) => {
      if (!result.ok && result.reason !== 'cancelled') uiStore.getState().toast('warn', t('The floating window could not be opened.', { ns: 'toasts' }));
    });
  }, [t]);
  if (tools.isEmbedded() || !tools.documentPip.isSupported()) return null;
  return (
    <>
      <IconButton label={open ? t('Close floating window', { ns: 'buttons' }) : t('Open floating window', { ns: 'buttons' })} icon={<PanelRightIcon />} onClick={onClick} />
      {container && createPortal(children, container)}
    </>
  );
}

import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { getMediaTools } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { IconButton, PanelRightIcon } from '../../ui';
import { findTileVideo } from './tileVideo';
import type { TileMenuItem } from './TileMenu';

type Translate = ReturnType<typeof useI18n>['t'];

/** Menu entry that toggles picture-in-picture for one tile video. Without the API it answers with a notice. */
export function pipTileItem(t: Translate, tileId: string): TileMenuItem {
  return {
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
  };
}

export interface DocumentPipActionProps {
  /** Compact room view, rendered with a portal into the floating window while it is open. */
  children?: ReactNode;
}

/** State and toggle of the Document PiP window (the button of the header and the row of the More menu share them). */
export function useDocumentPip(): { available: boolean; open: boolean; toggle: () => void } {
  const { t } = useI18n();
  const open = useSyncExternalStore(
    (cb) => getMediaTools().documentPip.subscribe(cb),
    () => getMediaTools().documentPip.isOpen(),
  );
  const toggle = useCallback(() => {
    const pip = getMediaTools().documentPip;
    if (pip.isOpen()) {
      pip.close();
      return;
    }
    void pip.open().then((result) => {
      if (!result.ok && result.reason !== 'cancelled') uiStore.getState().toast('warn', t('The floating window could not be opened.', { ns: 'toasts' }));
    });
  }, [t]);
  const tools = getMediaTools();
  return { available: !tools.isEmbedded() && tools.documentPip.isSupported(), open, toggle };
}

/**
 * The portal of the compact view into the floating window. Mount it for as long as the room page is up, whatever shows the toggle: unmounting
 * closes the window synchronously, so the portal never outlives its owner.
 */
export function DocumentPipPortal({ children }: DocumentPipActionProps) {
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
  return container ? createPortal(children, container) : null;
}

/** The toggle button. Not rendered when the API is missing or the page is embedded. */
export function DocumentPipButton() {
  const { t } = useI18n();
  const { available, open, toggle } = useDocumentPip();
  if (!available) return null;
  return <IconButton label={open ? t('Close floating window', { ns: 'buttons' }) : t('Open floating window', { ns: 'buttons' })} icon={<PanelRightIcon />} onClick={toggle} />;
}

/** Document PiP toggle plus the portal of the compact view (the two parts together; the room page mounts them apart, see `Room`). */
export function DocumentPipAction({ children }: DocumentPipActionProps) {
  return (
    <>
      <DocumentPipButton />
      <DocumentPipPortal>{children}</DocumentPipPortal>
    </>
  );
}

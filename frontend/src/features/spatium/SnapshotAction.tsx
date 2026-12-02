import { useCallback } from 'react';

import { getMediaTools, type SnapshotResult } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { DownloadIcon, IconButton } from '../../ui';
import { findTileVideo, listTileVideos } from './tileVideo';
import type { TileMenuItem } from './TileMenu';

type Translate = ReturnType<typeof useI18n>['t'];

function reportFailure(t: Translate, result: Extract<SnapshotResult, { ok: false }>): void {
  const message =
    result.reason === 'no-frame'
      ? t('There is no video frame to capture yet.', { ns: 'toasts' })
      : result.reason === 'tainted'
        ? t('The browser blocked the snapshot of this video.', { ns: 'toasts' })
        : t('The snapshot could not be created.', { ns: 'toasts' });
  uiStore.getState().toast('warn', message);
}

async function run(t: Translate, kind: string, capture: () => Promise<SnapshotResult>): Promise<void> {
  const tools = getMediaTools();
  const result = await capture();
  if (!result.ok) {
    reportFailure(t, result);
    return;
  }
  tools.snapshot.download(result.blob, tools.snapshot.fileName(roomStore.getState().roomId, kind, new Date()));
}

/** Menu entry that saves the tile video as PNG (mounted for every tile with a picture by `useTileMediaMenuItems`). */
export function snapshotTileItem(t: Translate, tileId: string): TileMenuItem {
  return {
    id: `snapshot:${tileId}`,
    label: t('Save snapshot (PNG)', { ns: 'buttons' }),
    onSelect: () => {
      void run(t, 'tile', () => getMediaTools().snapshot.video(findTileVideo(tileId)));
    },
  };
}

/** Saves a PNG composed from every tile with a frame (the header button and the row of the More menu of a narrow screen share it). */
export function useRoomSnapshot(): () => void {
  const { t } = useI18n();
  return useCallback(() => {
    void run(t, 'room', () => getMediaTools().snapshot.room(listTileVideos()));
  }, [t]);
}

/** Button that saves a PNG composed from every tile with a frame. */
export function SnapshotAction() {
  const { t } = useI18n();
  const onClick = useRoomSnapshot();
  return <IconButton label={t('Save room snapshot', { ns: 'buttons' })} icon={<DownloadIcon />} onClick={onClick} />;
}

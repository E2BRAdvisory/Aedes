import { useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import { usePeersStore } from '../../store/peersStore';
import { useViewStore } from '../../store/viewStore';
import { selectTileIds } from './Grid';
import { parseTileId, type TileDescriptor } from './layout';
import { VideoTile } from './VideoTile';

/**
 * The compact room view that `DocumentPipAction` renders in the floating window (P5-T19): the pictures of the room in a flowing grid, no
 * menus and no audio. The sound stays with the `PeerAudio` of the main window, so the window can be closed without a gap and a second
 * window never doubles it; the tiles share the streams of the main window's tiles.
 */
export function CompactRoom() {
  const { t } = useI18n();
  const selfId = usePeersStore((s) => s.self?.peerId ?? null);
  const ids = usePeersStore(useShallow(selectTileIds));
  const hideSelf = useViewStore((s) => s.hideSelf);
  const tiles = useMemo(
    () => ids.flatMap((id): TileDescriptor[] => {
      const tile = parseTileId(id, selfId);
      return tile === null || (hideSelf && tile.self && tile.kind === 'cam') ? [] : [tile];
    }),
    [ids, selfId, hideSelf],
  );
  const onPin = useCallback((): void => undefined, []);
  return (
    <div className="sp-compact" translate="no" role="region" aria-label={t('Floating room view', { ns: 'labels' })}>
      {tiles.map((tile) => (
        <VideoTile key={tile.id} tile={tile} variant="compact" pinned={false} onPin={onPin} />
      ))}
    </div>
  );
}

import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { usePeersStore } from '../../store/peersStore';
import { fullscreenTileItem } from './FullscreenAction';
import type { TileDescriptor } from './layout';
import { pipTileItem } from './PipAction';
import { snapshotTileItem } from './SnapshotAction';
import type { TileMenuItem } from './TileMenu';

const CACHE_MAX = 64;

interface CacheEntry {
  t: unknown;
  epoch: number;
  items: readonly TileMenuItem[];
}

/**
 * `Grid.tileMenuItems` provider of the media entries of a tile (P5-T19): save a snapshot (PNG), full screen, picture-in-picture. They are
 * offered on the tiles that show a picture (a camera that is on, any shared screen): a tile with an avatar has nothing to capture or to float.
 * Compose it with the other providers through `composeTileMenuItems`; the flags `local.snapshot`, `main.fullscreen` and `main.pip` gate the
 * entries (`snapshot:<tile>`, `fullscreen:<tile>`, `pip:<tile>`) in `gateTileMenu`. The array of a tile keeps its identity while the language does.
 */
export function useTileMediaMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, epoch } = useI18n();
  const liveRemote = usePeersStore(useShallow((s) => [...s.peers.values()].filter((p) => p.status.video && p.streams.cam !== undefined).map((p) => p.peerId)));
  const selfLive = useMediaStore((s) => s.local.cam.enabled && s.local.cam.stream !== null);
  const [cache] = useState(() => new Map<string, CacheEntry>());
  return useMemo(
    () => (tile: TileDescriptor): readonly TileMenuItem[] | undefined => {
      const live = tile.kind === 'screen' || (tile.self ? selfLive : liveRemote.includes(tile.peerId));
      if (!live) {
        cache.delete(tile.id);
        return undefined;
      }
      const hit = cache.get(tile.id);
      if (hit?.t === t && hit.epoch === epoch) return hit.items;
      const items = [snapshotTileItem(t, tile.id), fullscreenTileItem(t, tile.id), pipTileItem(t, tile.id)];
      cache.set(tile.id, { t, epoch, items });
      // tiles of peers that left are never asked again: keep the cache bounded (a few tiles at a time, 6+ is a big call)
      if (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
      return items;
    },
    [t, epoch, liveRemote, selfLive, cache],
  );
}

import { useMemo, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import type { TileDescriptor } from '../spatium/layout';
import type { TileMenuItem } from '../spatium/TileMenu';
import { playerTileMenuItems, usePlayerSharingAvailable } from './commands';

/**
 * `Grid.tileMenuItems` provider of the player: "Share a video with {{name}}…" on the camera tile of every other participant.
 * Compose it with the moderation and view providers through `composeTileMenuItems`. The array of a tile keeps its identity
 * while the name, the language and the availability stay the same (`Grid` memoises on it).
 */
export function usePlayerTileMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, epoch } = useI18n();
  const available = usePlayerSharingAvailable();
  const [cache] = useState(() => new Map<string, { key: string; items: readonly TileMenuItem[] }>());
  return useMemo(() => {
    cache.clear();
    return (tile: TileDescriptor): readonly TileMenuItem[] | undefined => {
      if (!available || tile.self || tile.kind !== 'cam') return undefined;
      const peer = peersStore.getState().peers.get(tile.peerId);
      if (!peer) return undefined;
      const key = `${epoch}|${peer.name}`;
      const hit = cache.get(tile.id);
      if (hit?.key === key) return hit.items;
      const items = playerTileMenuItems({ peerId: peer.peerId, name: peer.name }, { t });
      cache.set(tile.id, { key, items });
      return items;
    };
  }, [t, epoch, available, cache]);
}

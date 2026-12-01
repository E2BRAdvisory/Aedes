import { useMemo } from 'react';

import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { canModerate } from '../moderation/permissions';
import type { TileDescriptor } from '../spatium/layout';
import type { TileMenuItem } from '../spatium/TileMenu';
import { useGeoApi, useGeoSnapshot } from './useGeo';

/**
 * `Grid.tileMenuItems` provider with the geolocation entry: "Request location" on the camera tile of another participant, for a
 * presenter-level user only (the hub refuses anyone else; a guest never sees the entry) and only when the server has geolocation on. The entry is disabled while a request to that
 * participant is waiting for its answer (the answer, or the end of the wait, shows in the location cards).
 *
 * A refusal that leaves no card (not presenter-level any more, the participant left, rate limit, no connection) is a toast with the
 * text of the error. The array keeps its identity per tile and state; the provider is a NEW function when the role, the waiting set or
 * the language changes, which is what makes the grid ask again.
 */
export function useGeoTileMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, translateError } = useI18n();
  const api = useGeoApi();
  const selfRole = useRoomStore((s) => s.role);
  // the server switches geolocation off (`features.geo` of `session.welcome`); unknown until the welcome arrives, so hidden then
  const enabled = useRoomStore((s) => s.serverInfo?.features.geo === true);
  const waiting = useGeoSnapshot()
    .outgoing.filter((r) => r.status === 'waiting')
    .map((r) => r.targetId)
    .sort()
    .join('|');
  return useMemo(() => {
    const cache = new Map<string, { waiting: boolean; items: readonly TileMenuItem[] }>();
    const waitingIds = new Set(waiting === '' ? [] : waiting.split('|'));
    return (tile: TileDescriptor): readonly TileMenuItem[] | undefined => {
      if (tile.kind !== 'cam' || tile.self || !enabled || !api.active || !canModerate(selfRole)) return undefined;
      if (!peersStore.getState().peers.has(tile.peerId)) return undefined;
      const isWaiting = waitingIds.has(tile.peerId);
      const hit = cache.get(tile.id);
      if (hit?.waiting === isWaiting) return hit.items;
      const items: readonly TileMenuItem[] = [
        {
          id: 'geo.request',
          label: isWaiting ? t('Location requested', { ns: 'buttons' }) : t('Request location', { ns: 'buttons' }),
          disabled: isWaiting,
          onSelect: () => {
            void api.request(tile.peerId).then((result) => {
              if (!result.ok) uiStore.getState().toast('error', translateError(result.code));
            });
          },
        },
      ];
      cache.set(tile.id, { waiting: isWaiting, items });
      return items;
    };
    // `t` and `translateError` change with the language: the provider is rebuilt when it does
  }, [t, translateError, api, enabled, selfRole, waiting]);
}

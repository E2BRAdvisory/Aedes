import { useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import type { Role } from '../../core/signaling/protocol.gen';
import { peersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';
import { EllipsisIcon, IconButton, Menu, MenuItem, MenuSeparator } from '../../ui';
import type { TileDescriptor } from '../spatium/layout';
import type { TileMenuItem } from '../spatium/TileMenu';
import type { ParticipantRowContext } from '../tabularium/participants/ParticipantRow';
import { peerMenuItems } from './PeerMenu';

interface CacheEntry {
  key: string;
  items: readonly TileMenuItem[] | undefined;
}

/**
 * `Grid.tileMenuItems` provider with the moderation entries. The returned function (and the arrays it returns) keep
 * their identity while nothing they depend on changed (own role, the target's role and screen state, language), so a
 * role change elsewhere does not re-render every tile; when the own role drops below presenter the arrays become
 * `undefined` and the tile menu disappears at once, also if it was open.
 */
export function useTileMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, translateError, epoch } = useI18n();
  const selfRole = useRoomStore((s) => s.role);
  const selfId = useRoomStore((s) => s.selfPeerId);
  // role + screen state of every peer: a change re-evaluates the provider, nothing else does
  const signature = useStore(
    peersStore,
    useShallow((s) => [...s.peers.values()].map((p) => `${p.peerId}|${p.name}|${p.role}|${p.status.screen ? 1 : 0}`)),
  );
  const [cache] = useState(() => new Map<string, CacheEntry>());
  return useMemo(() => {
    // forget the entries of peers that left (the signature lists the current ones)
    const present = new Set(signature.map((entry) => entry.split('|')[0]));
    for (const id of [...cache.keys()]) if (!present.has(id.slice(0, id.lastIndexOf(':')))) cache.delete(id);
    const tools = { t, translateError };
    return (tile: TileDescriptor) => {
      if (tile.self) return undefined;
      const peer = peersStore.getState().peers.get(tile.peerId);
      if (peer === undefined) return undefined;
      const key = `${selfId ?? ''}|${selfRole ?? ''}|${peer.name}|${peer.role}|${peer.status.screen ? 1 : 0}|${tile.kind}|${epoch}`;
      const hit = cache.get(tile.id);
      if (hit?.key === key) return hit.items;
      const items = peerMenuItems({ selfId, selfRole, peerId: peer.peerId, name: peer.name, role: peer.role, sharingScreen: peer.status.screen }, tools, tile.kind === 'screen' ? 'screen' : 'peer');
      const entry: CacheEntry = { key, items: items.length > 0 ? items : undefined };
      cache.set(tile.id, entry);
      return entry.items;
    };
  }, [t, translateError, epoch, selfRole, selfId, signature, cache]);
}

/**
 * Moderation menu of a participants row (`ParticipantsTab.renderActions`). Reads the roles live: it renders nothing for
 * the self row and for a guest, and when the role changes mid-session the menu (open or not) is unmounted.
 */
export function ParticipantActions({ peerId, isSelf, name, role }: ParticipantRowContext) {
  const { t, translateError } = useI18n();
  const selfRole: Role | null = useRoomStore((s) => s.role);
  const selfId = useRoomStore((s) => s.selfPeerId);
  const sharing = useStore(peersStore, (s) => s.peers.get(peerId)?.status.screen === true);
  const items = useMemo(
    () => (isSelf ? [] : peerMenuItems({ selfId, selfRole, peerId, name, role, sharingScreen: sharing }, { t, translateError })),
    [isSelf, selfId, selfRole, peerId, name, role, sharing, t, translateError],
  );
  if (items.length === 0) return null;
  const label = t('Moderation actions for {{name}}', { ns: 'labels', vars: { name } });
  return (
    <Menu label={label} placement="bottom" trigger={<IconButton size="sm" label={label} icon={<EllipsisIcon />} />}>
      {items.map((item) => (
        <ParticipantMenuEntry key={item.id} item={item} />
      ))}
    </Menu>
  );
}

function ParticipantMenuEntry({ item }: { item: TileMenuItem }) {
  return (
    <>
      {item.separatorBefore === true && <MenuSeparator />}
      <MenuItem onSelect={item.onSelect} tone={item.tone ?? 'default'} disabled={item.disabled === true}>
        {item.label}
      </MenuItem>
    </>
  );
}

/** Stable `renderActions` for `ParticipantsTab` (rows are memoised: keep its identity). */
export const renderParticipantActions = (context: ParticipantRowContext) => <ParticipantActions {...context} />;

import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../../i18n/react';
import type { PeerClient } from '../../../core/signaling/protocol.gen';
import { peersStore, type PeerView, type PeersState } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { SearchIcon } from '../../../ui/icons';
import { Spinner } from '../../../ui/Spinner';
import { ParticipantRow, type ParticipantRowContext, type RenameResult } from './ParticipantRow';

export interface ParticipantsTabProps {
  /** Per-peer action slot (mute, kick, promote... of P4-T17). Keep its identity stable. */
  renderActions?: (context: ParticipantRowContext) => ReactNode;
  /** `peer.rename` of the self row. Hidden when the identity is `nameLocked`. Without it the row offers no rename. */
  onRename?: (displayName: string) => Promise<RenameResult>;
  /** OS/browser of a peer when exposed by the room (`PeerClient`); not kept by `peersStore`. Must be cheap and stable. */
  getClient?: (peerId: string) => PeerClient | undefined;
}

export const SEARCH_ANNOUNCE_DEBOUNCE_MS = 400;
const ROLE_RANK = { host: 0, presenter: 1, guest: 2 } as const;

/** Case- and normalisation-insensitive form used by the search (NFC + locale-independent lower case). */
export const searchKey = (s: string): string => s.normalize('NFC').toLowerCase();

/**
 * Display order of the other participants, deterministic and stable: role (host, presenter, guest), then join time, then
 * `peerId` by code units (never locale-dependent). The self row is rendered apart, always first. O(n log n) per store change.
 */
export function compareParticipants(a: PeerView, b: PeerView): number {
  return ROLE_RANK[a.role] - ROLE_RANK[b.role] || a.joinedAt - b.joinedAt || (a.peerId < b.peerId ? -1 : a.peerId > b.peerId ? 1 : 0);
}

/** Ids of the peers matching `query`, in display order. Returns ids only so that `useShallow` keeps the list stable across audio-level updates. */
export const selectParticipantIds =
  (query: string) =>
  (s: PeersState): string[] => {
    const q = searchKey(query.trim());
    const out: PeerView[] = [];
    for (const p of s.peers.values()) if (q === '' || searchKey(p.name).includes(q)) out.push(p);
    return out.sort(compareParticipants).map((p) => p.peerId);
  };

/**
 * Participants tab: search, self row (inline rename), the other peers with role, media state and connection path.
 * The self row is always visible, also when the search matches no other peer. If self matches the search no "no match"
 * message is shown (the self row is the result); if self does not match, the message is shown and the self row stays.
 * Only the search outcome is announced (polite live region, debounced); the participant counter is not live.
 */
export function ParticipantsTab({ renderActions, onRename, getClient }: ParticipantsTabProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const searchId = useId();
  const select = useCallback((s: PeersState) => selectParticipantIds(query)(s), [query]);
  const ids = useStore(peersStore, useShallow(select));
  const total = useStore(peersStore, (s) => s.peers.size);
  const selfId = useStore(peersStore, (s) => s.self?.peerId ?? null);
  const selfName = useStore(peersStore, (s) => s.self?.name ?? null);
  const connection = useStore(roomStore, (s) => s.connection);
  const nameLocked = useStore(roomStore, (s) => s.serverInfo?.identity.nameLocked === true);

  const loading = selfId === null && (connection === 'idle' || connection === 'connecting' || connection === 'resuming');
  const canRename = onRename !== undefined && !nameLocked;
  const searching = query.trim() !== '';
  const selfMatches = selfName !== null && (!searching || searchKey(selfName).includes(searchKey(query.trim())));
  const results = ids.length + (selfMatches ? 1 : 0);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setAnnouncement(!searching ? '' : results === 0 ? t('No results', { ns: 'labels' }) : t('{{count}} results', { ns: 'labels', vars: { count: results } }));
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [searching, results, t]);

  return (
    <div className="ae-participants">
      <div className="ae-participants__search">
        <label htmlFor={searchId} className="ae-visually-hidden">
          {t('Search participants', { ns: 'labels' })}
        </label>
        <SearchIcon />
        <input
          id={searchId}
          type="search"
          className="ae-tabularium__input"
          value={query}
          placeholder={t('Search participants', { ns: 'labels' })}
          autoComplete="off"
          onChange={(e) => {
            setQuery(e.target.value);
          }}
        />
      </div>
      <p className="ae-participants__count">
        <span>{t('Participants', { ns: 'labels' })}</span> <span className="ae-participants__number">{total + (selfId === null ? 0 : 1)}</span>
      </p>
      <p role="status" aria-live="polite" className="ae-visually-hidden">
        {announcement}
      </p>
      {loading ? (
        <div className="ae-participants__empty">
          <Spinner label={t('Loading participants', { ns: 'labels' })} />
        </div>
      ) : (
        <ul className="ae-participants__list" aria-label={t('Participants', { ns: 'labels' })}>
          {selfId !== null && <ParticipantRow key={`self:${selfId}`} peerId={selfId} isSelf onRename={canRename ? onRename : undefined} renderActions={renderActions} />}
          {ids.map((id) => (
            <ParticipantRow key={id} peerId={id} isSelf={false} client={getClient?.(id)} renderActions={renderActions} />
          ))}
        </ul>
      )}
      {!loading && ids.length === 0 && !(searching && selfMatches) && (
        <p className="ae-participants__empty">{searching ? t('No participants match your search.', { ns: 'labels' }) : t('No one else is here yet.', { ns: 'labels' })}</p>
      )}
    </div>
  );
}

import { getPlayer, isSafePlayerUrl, type PlayerApi, type PlayerOutcome } from '../../app/services';
import type { UseI18n } from '../../i18n/react';
import { useRoomStore, roomStore } from '../../store/roomStore';
import { peersStore } from '../../store/peersStore';
import { toastQueue } from '../../ui/toastQueue';
import type { TileMenuItem } from '../spatium/TileMenu';
import { shareVideoStore, type ShareVideoRequest } from './shareState';

/** The server can switch the player off (`features.player`). Unknown (not in a room yet) counts as available: nothing can be sent anyway. */
export function playerSharingAvailable(): boolean {
  return roomStore.getState().serverInfo?.features.player !== false;
}

/** Reactive form of `playerSharingAvailable` for components. */
export function usePlayerSharingAvailable(): boolean {
  return useRoomStore((s) => s.serverInfo?.features.player !== false);
}

/**
 * Shares `url` with the room (`targetPeerId` omitted) or with one peer. The link is checked here first (https, public host:
 * the server's rules plus https only), so an invalid one never leaves the browser and gets the same `player.invalid_url`
 * code the server would answer with. Never rejects.
 */
export async function sharePlayerUrl(url: string, targetPeerId?: string, api: PlayerApi = getPlayer()): Promise<PlayerOutcome> {
  const value = url.trim();
  if (!isSafePlayerUrl(value)) return { ok: false, code: 'player.invalid_url' };
  try {
    return await api.open(value, targetPeerId);
  } catch {
    return { ok: false, code: 'client.disconnected' };
  }
}

/** Opens the share dialog (the `ShareVideoDialog` mounted in the room renders it). No-op when the server has the player off. */
export function openShareVideoDialog(request: ShareVideoRequest = {}): void {
  if (!playerSharingAvailable()) return;
  shareVideoStore.getState().open(request);
}

/**
 * "Share this video" from the chat (P5-T01 calls it for a link in a message or for a `/video <link>` style command): shares
 * the link with the whole room at once and reports the outcome as a toast. Returns whether the server accepted it.
 * An invalid link gets the `player.invalid_url` toast; with no link at all the dialog opens so that the user can type one.
 */
export async function shareVideoFromChat(url: string | undefined, tools: Pick<UseI18n, 't' | 'translateError'>): Promise<boolean> {
  if (!playerSharingAvailable()) return false;
  if (url === undefined || url.trim() === '') {
    openShareVideoDialog();
    return false;
  }
  const outcome = await sharePlayerUrl(url);
  if (outcome.ok) {
    toastQueue.push({ kind: 'success', message: tools.t('Video shared with the room', { ns: 'toasts' }) });
    return true;
  }
  toastQueue.push({ kind: 'error', message: tools.translateError(outcome.code) });
  return false;
}

export interface PlayerPeerTarget {
  peerId: string;
  name: string;
}

/** Tile-menu entries (to be composed by `composeTileMenuItems`) for one participant: "Share a video with {{name}}…". Empty for the own tile or when the server has the player off. */
export function playerTileMenuItems(peer: PlayerPeerTarget, tools: Pick<UseI18n, 't'>): TileMenuItem[] {
  if (!playerSharingAvailable() || peer.peerId === peersStore.getState().self?.peerId) return [];
  return [
    {
      id: 'player.share',
      label: tools.t('Share a video with {{name}}…', { ns: 'buttons', vars: { name: peer.name } }),
      onSelect: () => {
        openShareVideoDialog({ targetPeerId: peer.peerId });
      },
    },
  ];
}

import { memo, useEffect, useRef, type ReactNode } from 'react';

import type { IcePath, PeerIceState } from '../../core/events/EventBus';
import type { Role } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { usePeersStore } from '../../store/peersStore';
import { announce, HandIcon, MicOffIcon, PinIcon, ScreenShareIcon, VideoOffIcon, VolumeIcon, WifiIcon } from '../../ui';

export interface TileFlags {
  muted: boolean;
  camOff: boolean;
  hand: boolean;
  /** The tile's peer is sharing a screen (shown on the camera tile; the screen tile itself is the share). */
  screen: boolean;
  speaking: boolean;
  pinned: boolean;
  role: Role;
}

/** Text of every state of a tile, for the accessible description (state is never conveyed by colour alone). */
export function useTileStateLabels(flags: TileFlags): string[] {
  const { t } = useI18n();
  const out: string[] = [];
  if (flags.role === 'host') out.push(t('Host', { ns: 'labels' }));
  if (flags.role === 'presenter') out.push(t('Presenter', { ns: 'labels' }));
  if (flags.speaking) out.push(t('Speaking', { ns: 'labels' }));
  if (flags.muted) out.push(t('Microphone muted', { ns: 'labels' }));
  if (flags.camOff) out.push(t('Camera off', { ns: 'labels' }));
  if (flags.hand) out.push(t('Hand raised', { ns: 'labels' }));
  if (flags.screen) out.push(t('Sharing screen', { ns: 'labels' }));
  if (flags.pinned) out.push(t('Pinned', { ns: 'labels' }));
  return out;
}

function Chip({ tone, icon, children, testId }: { tone?: 'danger' | 'active'; icon: ReactNode; children: string; testId: string }) {
  return (
    <span className={tone === undefined ? 'sp-chip' : `sp-chip sp-chip--${tone}`} data-testid={testId} title={children}>
      {icon}
      <span className="sp-chip__text">{children}</span>
    </span>
  );
}

/**
 * Indicator row of a tile (presenter/host badge, muted, camera off, hand, screen, speaking, pinned). Every indicator
 * is an icon plus a text label (the label collapses to the icon on small tiles through CSS, `title` keeps it).
 * Presentational and memoised: the connection badge lives in `TileConnection` so that RTT updates stay local.
 */
export const TileStatus = memo(function TileStatus(flags: TileFlags) {
  const { t } = useI18n();
  return (
    <div className="sp-status">
      {(flags.role === 'host' || flags.role === 'presenter') && (
        <span className="sp-badge" data-testid="sp-badge-role">
          {flags.role === 'host' ? t('Host', { ns: 'labels' }) : t('Presenter', { ns: 'labels' })}
        </span>
      )}
      {flags.muted && (
        <Chip tone="danger" icon={<MicOffIcon />} testId="sp-ind-muted">
          {t('Microphone muted', { ns: 'labels' })}
        </Chip>
      )}
      {flags.camOff && (
        <Chip tone="danger" icon={<VideoOffIcon />} testId="sp-ind-camoff">
          {t('Camera off', { ns: 'labels' })}
        </Chip>
      )}
      {flags.hand && (
        <Chip icon={<HandIcon />} testId="sp-ind-hand">
          {t('Hand raised', { ns: 'labels' })}
        </Chip>
      )}
      {flags.screen && (
        <Chip tone="active" icon={<ScreenShareIcon />} testId="sp-ind-screen">
          {t('Sharing screen', { ns: 'labels' })}
        </Chip>
      )}
      {flags.speaking && (
        <Chip tone="active" icon={<VolumeIcon />} testId="sp-ind-speaking">
          {t('Speaking', { ns: 'labels' })}
        </Chip>
      )}
      {flags.pinned && (
        <Chip icon={<PinIcon />} testId="sp-ind-pinned">
          {t('Pinned', { ns: 'labels' })}
        </Chip>
      )}
    </div>
  );
});

export type ConnectionKind = 'direct' | 'relayed' | 'connecting' | 'reconnecting' | 'failed' | 'closed';

/** Maps the transport state of a peer to the badge kind. Ocra (relayed) is reserved for a TURN relay (R15). */
export function connectionKind(ice: PeerIceState, path: IcePath, signaling: 'online' | 'reconnecting'): ConnectionKind {
  if (ice === 'failed') return 'failed';
  if (ice === 'closed') return 'closed';
  if (ice === 'disconnected' || signaling === 'reconnecting') return 'reconnecting';
  if (ice === 'connected' || ice === 'completed') return path === 'relayed' ? 'relayed' : path === 'direct' ? 'direct' : 'connecting';
  return 'connecting';
}

/**
 * Per-tile connection state of a remote peer, subscribed on its own: an RTT or bitrate update re-renders this badge
 * only, never the tile. Failed = Terracotta, relayed = Ocra, direct = Verde Ossidiana, everything else neutral.
 */
export const TileConnection = memo(function TileConnection({ peerId, name }: { peerId: string; name: string }) {
  const { t } = useI18n();
  const ice = usePeersStore((s) => s.peers.get(peerId)?.connection.ice ?? 'new');
  const path = usePeersStore((s) => s.peers.get(peerId)?.connection.path ?? 'unknown');
  const signaling = usePeersStore((s) => s.peers.get(peerId)?.connection.signaling ?? 'online');
  const rttMs = usePeersStore((s) => s.peers.get(peerId)?.connection.rttMs ?? null);
  const kind = connectionKind(ice, path, signaling);

  const failedMessage = t('Connection to {{name}} failed', { ns: 'toasts', vars: { name } });
  const latestMessage = useRef(failedMessage);
  useEffect(() => {
    latestMessage.current = failedMessage;
  });
  useEffect(() => {
    if (kind === 'failed') announce(latestMessage.current);
  }, [kind]);

  const label: Record<ConnectionKind, string> = {
    direct: t('P2P', { ns: 'labels' }),
    relayed: t('Relay', { ns: 'labels' }),
    connecting: t('Connecting…', { ns: 'labels' }),
    reconnecting: t('Reconnecting…', { ns: 'labels' }),
    failed: t('Connection failed', { ns: 'labels' }),
    closed: t('Disconnected', { ns: 'labels' }),
  };
  return (
    <span className={`sp-conn sp-conn--${kind}`} data-testid="sp-conn" data-kind={kind} title={label[kind]}>
      <WifiIcon />
      <span className="sp-conn__text">{label[kind]}</span>
      {rttMs !== null && (kind === 'direct' || kind === 'relayed') && (
        <span className="sp-conn__rtt" data-testid="sp-conn-rtt">
          {Math.round(rttMs)} ms
        </span>
      )}
    </span>
  );
});

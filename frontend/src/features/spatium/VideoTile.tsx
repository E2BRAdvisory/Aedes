import { memo, useEffect, useId, useMemo, useRef, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { sharedScreenStream, usePeersStore, type PeerView } from '../../store/peersStore';
import { useSettingsStore } from '../../store/settingsStore';
import { AvatarFallback } from './AvatarFallback';
import type { TileDescriptor } from './layout';
import { useAttachStream } from './media';
import { useTouchZoom } from './useTouchZoom';
import { TileConnection, TileStatus, useTileStateLabels, type TileFlags } from './TileStatus';
import { TileMenu, type TileMenuItem } from './TileMenu';

/** `compact`: the tile of the floating room view (Document PiP): no menu, no zoom. */
export type TileVariant = 'grid' | 'stage' | 'strip' | 'compact';

export interface VideoTileProps {
  tile: TileDescriptor;
  variant?: TileVariant;
  pinned: boolean;
  /** Pins this tile (`tile.id`) or, with `null`, clears the pin. Must keep its identity: the tile is memoised. */
  onPin: (tileId: string | null) => void;
  /** Entries other features add to the tile menu (moderation, per-tile actions). Keep the array stable (`useMemo`). */
  extraMenuItems?: readonly TileMenuItem[] | undefined;
  /** P4-T19: drawn over the picture of a SHARED SCREEN tile (annotations). Keep it stable (`useMemo`): the tile is memoised. */
  overlay?: ReactNode;
}

/**
 * Test seam: called after every commit of a tile with its id, so that tests can prove an audio-level or RTT update does
 * not re-render tiles. Never set in production code.
 */
export const tileProbe: { onCommit: ((tileId: string) => void) | null } = { onCommit: null };

interface PeerFields {
  name: string;
  avatar: string | null;
  role: PeerView['role'];
  audio: boolean;
  video: boolean;
  hand: boolean;
  screen: boolean;
  privacy: boolean;
  speaking: boolean;
  camStream: MediaStream | undefined;
  screenStream: MediaStream | undefined;
}

function pickPeer(p: PeerView | null | undefined): PeerFields | null {
  if (!p) return null;
  return {
    name: p.name,
    avatar: p.avatar,
    role: p.role,
    audio: p.status.audio,
    video: p.status.video,
    hand: p.status.hand,
    screen: p.status.screen,
    privacy: p.status.privacy,
    speaking: p.speaking,
    camStream: p.streams.cam,
    screenStream: sharedScreenStream(p),
  };
}

/**
 * One video tile (camera or screen of a peer, local or remote). It subscribes to its own peer only and to the fields it
 * draws: `volumeLevel`, RTT and bitrate are not among them, so audio-level and stats updates never re-render it.
 */
export const VideoTile = memo(function VideoTile({ tile, variant = 'grid', pinned, onPin, extraMenuItems, overlay }: VideoTileProps) {
  const { t } = useI18n();
  const { self, kind } = tile;
  const remote = usePeersStore(useShallow((s) => (self ? null : pickPeer(s.peers.get(tile.peerId)))));
  const own = usePeersStore(useShallow((s) => (self ? pickPeer(s.self) : null)));
  const local = useMediaStore(
    useShallow((s) =>
      self ? { micOn: s.local.mic.enabled, camOn: s.local.cam.enabled, camStream: s.local.cam.stream, screenStream: s.local.screen.stream } : null,
    ),
  );
  const mirrorSetting = useSettingsStore((s) => s.mirrorSelfVideo);

  const peer = self ? own : remote;
  const name = peer?.name ?? '';
  const stream = self ? (kind === 'screen' ? local?.screenStream : local?.camStream) : kind === 'screen' ? peer?.screenStream : peer?.camStream;
  const cameraOn = self ? (local?.camOn ?? false) : (peer?.video ?? false);
  const showVideo = stream !== undefined && stream !== null && (kind === 'screen' || cameraOn);
  const micOn = self ? (local?.micOn ?? false) : (peer?.audio ?? false);

  const flags: TileFlags = {
    muted: kind === 'cam' && !micOn,
    camOff: kind === 'cam' && !showVideo,
    hand: kind === 'cam' && (peer?.hand ?? false),
    screen: kind === 'screen' || (!self && (peer?.screen ?? false)),
    speaking: kind === 'cam' && (peer?.speaking ?? false),
    pinned,
    role: kind === 'cam' ? (peer?.role ?? 'guest') : 'guest',
  };
  const stateLabels = useTileStateLabels(flags);

  const videoRef = useRef<HTMLVideoElement>(null);
  useAttachStream(videoRef, stream);
  // P5-T21: pinch / pan / menu zoom of the picture (a shared screen and the stage tile are pinchable)
  const tileRef = useRef<HTMLDivElement>(null);
  const zoom = useTouchZoom(tileRef, { tileId: tile.id, enabled: variant !== 'compact' && (kind === 'screen' || variant === 'stage'), mounted: peer !== null });

  useEffect(() => {
    tileProbe.onCommit?.(tile.id);
  });

  const descriptionId = useId();
  const shown = self
    ? kind === 'screen'
      ? t('{{name}} (you, screen)', { ns: 'labels', vars: { name } })
      : t('{{name}} (you)', { ns: 'labels', vars: { name } })
    : kind === 'screen'
      ? t('{{name}} (screen)', { ns: 'labels', vars: { name } })
      : name;

  const menuItems = useMemo<readonly TileMenuItem[]>(
    () => [
      {
        id: 'pin',
        label: pinned ? t('Unpin', { ns: 'buttons' }) : t('Pin', { ns: 'buttons' }),
        onSelect: () => {
          onPin(pinned ? null : tile.id);
        },
      },
      ...(extraMenuItems ?? []).map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item)),
    ],
    [pinned, onPin, tile.id, extraMenuItems, t],
  );

  if (!peer) return null;
  // a screen tile exists for a screen that is shared (Grid decides); mounted alone without one it draws nothing, no overlay either
  if (kind === 'screen' && (stream === undefined || stream === null)) return null;
  const mirrored = self && kind === 'cam' && mirrorSetting;
  return (
    <div
      ref={tileRef}
      className="sp-tile"
      role="group"
      aria-label={shown}
      aria-describedby={stateLabels.length > 0 ? descriptionId : undefined}
      tabIndex={0}
      data-sp-tile=""
      data-tile-id={tile.id}
      data-kind={kind}
      data-variant={variant}
      data-speaking={flags.speaking ? 'true' : 'false'}
      data-pinned={pinned ? 'true' : 'false'}
    >
      <video
        ref={videoRef}
        className={['sp-video', mirrored ? 'sp-video--mirror' : '', peer.privacy && kind === 'cam' ? 'sp-video--privacy' : '', showVideo ? '' : 'sp-video--hidden']
          .filter(Boolean)
          .join(' ')}
        playsInline
        muted
        autoPlay
        disablePictureInPicture
        tabIndex={-1}
        aria-hidden="true"
      />
      {kind === 'screen' && overlay}
      {!showVideo && kind === 'cam' && <AvatarFallback name={name} avatar={peer.avatar} />}
      {stateLabels.length > 0 && (
        <span id={descriptionId} className="ae-visually-hidden">
          {stateLabels.join(', ')}
        </span>
      )}
      <div className="sp-tile__top">
        <TileStatus {...flags} />
        {variant !== 'compact' && <TileMenu participant={name} items={menuItems} />}
      </div>
      {zoom.scale > 1 && (
        <button type="button" className="sp-tile__zoom" onClick={zoom.reset} aria-label={t('Reset zoom', { ns: 'buttons' })}>
          <span aria-hidden="true">{`${zoom.scale.toFixed(1)}×`}</span>
        </button>
      )}
      <div className="sp-tile__bottom">
        <span className="sp-tile__name" dir="auto">
          {shown}
        </span>
        {!self && kind === 'cam' && <TileConnection peerId={tile.peerId} name={name} />}
      </div>
    </div>
  );
});

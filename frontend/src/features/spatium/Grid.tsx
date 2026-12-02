import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { peersStore, sharedScreenStream, usePeersStore, type PeersState } from '../../store/peersStore';
import { useSettingsStore } from '../../store/settingsStore';
import { uiStore, useUIStore } from '../../store/uiStore';
import { useViewStore, viewStore } from '../../store/viewStore';
import { announce, usePrefersReducedMotion } from '../../ui';
import { toScreenCameraMode } from './layouts';
import { computeGrid, GRID_GAP_PX, parseTileId, pickStage, ratioValue, tileIdOf, type TileDescriptor } from './layout';
import { MediaUnlockContext, type MediaUnlockRegistry } from './media';
import { PeerAudio } from './PeerAudio';
import { ScreenCameraLayout } from './ScreenCameraLayout';
import { ScreenStage } from './ScreenStage';
import type { TileMenuItem } from './TileMenu';
import { useElementSize } from './useElementSize';
import { VideoTile } from './VideoTile';
import './Spatium.css';

export interface GridProps {
  /** Registry for media elements blocked by the autoplay policy (the app passes `core/media/audioUnlock`). */
  mediaUnlock?: MediaUnlockRegistry;
  /**
   * Extra tile-menu entries per tile (moderation, per-tile actions). Called while rendering a tile list; return the
   * same array for the same tile while nothing changed, or every tile re-renders.
   */
  tileMenuItems?: (tile: TileDescriptor) => readonly TileMenuItem[] | undefined;
  /**
   * P4-T19 (mount point of the annotations, P5-T08): drawn over the picture of every SHARED SCREEN tile; `tile.peerId` is the
   * owner of the screen and `findTileVideo(tile.id)` gives the video element. Return the same node for the same tile while nothing
   * changed, or the tile re-renders.
   */
  screenOverlay?: (tile: TileDescriptor) => ReactNode;
}

/** Tile ids in display order: own camera, own screen, then every remote peer (join order) camera + screen. */
export const selectTileIds = (s: PeersState): string[] => {
  const ids: string[] = [];
  if (s.self) ids.push(tileIdOf(s.self.peerId, 'cam'));
  for (const p of [...s.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt || a.peerId.localeCompare(b.peerId))) {
    ids.push(tileIdOf(p.peerId, 'cam'));
    if (sharedScreenStream(p)) ids.push(tileIdOf(p.peerId, 'screen')); // a stream alone is not a share: the transceiver is there from the start
  }
  return ids;
};

const selectRemoteIds = (s: PeersState): string[] => [...s.peers.keys()].sort();

/**
 * Spatium: the video grid. Adaptive grid for 1..N tiles, or a stage (pinned tile, shared screen or active speaker)
 * with the other tiles in a strip. Reads the stores only; media elements get their stream through `media.ts`.
 *
 * Styling and the CSP: the dynamic numbers (columns, rows, tile width, gap) are CSS custom properties set from an
 * effect with `element.style.setProperty` (CSSOM). The markup itself has no `style` attribute, so the layout keeps
 * working under a `style-src` that forbids inline styles; everything else is classes and `data-*` attributes.
 */
export function Grid({ mediaUnlock, tileMenuItems, screenOverlay }: GridProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const size = useElementSize(rootRef);
  const reducedMotion = usePrefersReducedMotion();

  const view = useSettingsStore((s) => s.participantView);
  const aspect = useSettingsStore((s) => s.aspectRatio);
  const fit = useSettingsStore((s) => s.videoObjectFit);
  const pinPosition = useSettingsStore((s) => s.pinPosition);

  const selfId = usePeersStore((s) => s.self?.peerId ?? null);
  const baseIds = usePeersStore(useShallow(selectTileIds));
  const remoteIds = usePeersStore(useShallow(selectRemoteIds));
  const selfScreen = useMediaStore((s) => s.local.screen.stream !== null);
  const pinnedId = useUIStore((s) => s.pinnedTile);
  const activeSpeaker = useActiveSpeaker(view === 'speaker' || view === 'sidebar');

  // Descriptors are cached per id so that tiles whose id did not change get the very same object (their `memo` holds).
  const [descriptors] = useState(() => new Map<string, TileDescriptor>());
  const allTiles = useMemo(() => {
    const ids = [...baseIds];
    if (selfId !== null && selfScreen) ids.splice(1, 0, tileIdOf(selfId, 'screen'));
    const out: TileDescriptor[] = [];
    for (const id of ids) {
      const parsed = parseTileId(id, selfId);
      if (!parsed) continue;
      const cached = descriptors.get(id);
      const kept = cached?.self === parsed.self ? cached : parsed;
      descriptors.set(id, kept);
      out.push(kept);
    }
    for (const id of [...descriptors.keys()]) if (!ids.includes(id)) descriptors.delete(id);
    return out;
  }, [baseIds, selfId, selfScreen, descriptors]);

  // P5-T21: "hide me" drops the own camera tile from the view (the own screen share stays); focus and zoom of vanished tiles go.
  const hideSelf = useViewStore((s) => s.hideSelf);
  const focusedId = useViewStore((s) => s.focusedTile);
  const screenCameraMode = toScreenCameraMode(useSettingsStore((s) => s.screenCameraLayout));
  const mobile = useUIStore((s) => s.layout.mobile);
  // A camera that is off is not worth a floating preview: its avatar tile stays an ordinary tile in the strip.
  const liveCams = usePeersStore(useShallow((s) => [...s.peers.values()].filter((p) => p.status.video && p.streams.cam !== undefined).map((p) => p.peerId)));
  const selfCamLive = useMediaStore((s) => s.local.cam.enabled && s.local.cam.stream !== null);
  const tiles = useMemo(() => (hideSelf ? allTiles.filter((tile) => !(tile.self && tile.kind === 'cam')) : allTiles), [allTiles, hideSelf]);
  const tileKey = tiles.map((tile) => tile.id).join('|');
  useEffect(() => {
    viewStore.getState().pruneTiles(tileKey === '' ? [] : tileKey.split('|'));
  }, [tileKey]);
  useEffect(
    () => () => {
      viewStore.getState().resetRoom();
    },
    [],
  );
  const focusValid = focusedId !== null && tiles.length > 1 && tiles.some((tile) => tile.id === focusedId);

  // The remembered speaker may have left (or the room changed): only a current remote peer counts.
  const speaker = activeSpeaker !== null && remoteIds.includes(activeSpeaker) ? activeSpeaker : null;

  // A pin that points at a tile that left (peer.left, screen stopped, room change) is dropped, not kept stale.
  const pinValid = pinnedId !== null && tiles.some((tile) => tile.id === pinnedId);
  useEffect(() => {
    if (pinnedId !== null && !pinValid && uiStore.getState().pinnedTile === pinnedId) uiStore.getState().pin(null);
  }, [pinnedId, pinValid]);

  const stageId = pickStage({ view, tiles, pinned: focusValid ? focusedId : pinValid ? pinnedId : null, speaker });
  const staged = stageId === null ? null : (tiles.find((tile) => tile.id === stageId) ?? null);
  const focused = staged !== null && focusValid && staged.id === focusedId;
  // Screen + camera of the same sharer share the stage in pip / split (desktop); on mobile the camera is a thumbnail.
  const companion =
    staged !== null && staged.kind === 'screen' && screenCameraMode !== 'separate' && !mobile && !focused
      ? (tiles.find((tile) => tile.kind === 'cam' && tile.peerId === staged.peerId && (tile.self ? selfCamLive : liveCams.includes(tile.peerId))) ?? null)
      : null;
  const strip = staged === null || focused ? [] : tiles.filter((tile) => tile.id !== staged.id && tile.id !== companion?.id);

  const layout = useMemo(() => computeGrid(tiles.length, size.width, size.height, ratioValue(aspect)), [tiles.length, size.width, size.height, aspect]);

  // CSSOM only (see the component comment). Removed again when the value is unknown so the CSS fallback applies.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.style.setProperty('--sp-cols', String(layout.cols));
    root.style.setProperty('--sp-rows', String(layout.rows));
    root.style.setProperty('--sp-gap', `${GRID_GAP_PX}px`);
    if (layout.tileWidth > 0) root.style.setProperty('--sp-tile-w', `${layout.tileWidth}px`);
    else root.style.removeProperty('--sp-tile-w');
  }, [layout]);

  useScreenShareAnnouncements(tiles);

  const onPin = useCallback((tileId: string | null) => {
    uiStore.getState().pin(tileId);
  }, []);

  // Arrow keys / Home / End move focus between tiles (the tiles are the focus stops; each also holds its menu button).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && focusValid && !event.defaultPrevented) {
      event.preventDefault();
      viewStore.getState().focus(null);
      return;
    }
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.hasAttribute('data-sp-tile')) return;
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-sp-tile]')];
    const index = all.indexOf(target);
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    let next: HTMLElement | undefined;
    if (delta !== 0) next = all[(index + delta + all.length) % all.length];
    else if (event.key === 'Home') next = all[0];
    else if (event.key === 'End') next = all[all.length - 1];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  const renderTile = (tile: TileDescriptor, variant: 'grid' | 'stage' | 'strip') => (
    <VideoTile key={tile.id} tile={tile} variant={variant} pinned={pinValid && pinnedId === tile.id} onPin={onPin} extraMenuItems={tileMenuItems?.(tile)} overlay={tile.kind === 'screen' ? screenOverlay?.(tile) : undefined} />
  );

  return (
    <MediaUnlockContext.Provider value={mediaUnlock ?? null}>
      <div
        ref={rootRef}
        className="sp-root"
        translate="no" // participant names are not text to translate
        data-testid="sp-root"
        data-mode={staged ? 'stage' : 'grid'}
        data-focus={focused ? 'true' : 'false'}
        data-scroll={layout.scroll ? 'true' : 'false'}
        data-ratio={aspect}
        data-fit={fit}
        data-strip={pinPosition}
        data-reduced-motion={reducedMotion ? 'true' : 'false'}
        role="region"
        aria-label={t('Participants', { ns: 'labels' })}
        onKeyDown={onKeyDown}
      >
        {staged && staged.kind === 'screen' && mobile ? (
          <ScreenStage stage={renderTile(staged, 'stage')} strip={strip.map((tile) => renderTile(tile, 'strip'))} />
        ) : staged && companion && screenCameraMode !== 'separate' ? (
          <div className="sp-stage-layout">
            <div className="sp-stage">
              <ScreenCameraLayout mode={screenCameraMode} screen={renderTile(staged, 'stage')} camera={renderTile(companion, 'strip')} />
            </div>
            {strip.length > 0 && <div className="sp-strip">{strip.map((tile) => renderTile(tile, 'strip'))}</div>}
          </div>
        ) : staged ? (
          <div className="sp-stage-layout">
            <div className="sp-stage">{renderTile(staged, 'stage')}</div>
            {!focused && <div className="sp-strip">{strip.map((tile) => renderTile(tile, 'strip'))}</div>}
          </div>
        ) : (
          <div className="sp-grid">{tiles.map((tile) => renderTile(tile, 'grid'))}</div>
        )}
        {hideSelf && (
          <button
            type="button"
            className="sp-show-self"
            onClick={() => {
              viewStore.getState().setHideSelf(false);
            }}
          >
            {t('Show my tile', { ns: 'buttons' })}
          </button>
        )}
        <div className="sp-audio" aria-hidden="true">
          {remoteIds.map((id) => (
            <PeerAudio key={id} peerId={id} />
          ))}
        </div>
      </div>
    </MediaUnlockContext.Provider>
  );
}

/**
 * A remote screen share starting or stopping is the only layout news worth a screen-reader announcement (polite, once
 * per change; speaking and connection updates are deliberately silent here). The name is cached while the share is
 * live, because by the time a share ends because its peer left, the peer is already gone from the store.
 */
function useScreenShareAnnouncements(tiles: readonly TileDescriptor[]): void {
  const { t } = useI18n();
  const screenKey = tiles.filter((tile) => tile.kind === 'screen' && !tile.self).map((tile) => tile.peerId).join('|');
  const previous = useRef<string[]>([]);
  const names = useRef(new Map<string, string>());
  const started = (name: string) => t('{{name}} started sharing their screen', { ns: 'toasts', vars: { name } });
  const stopped = (name: string) => t('{{name}} stopped sharing their screen', { ns: 'toasts', vars: { name } });
  const latest = useRef({ started, stopped });
  useEffect(() => {
    latest.current = { started, stopped };
  });
  useEffect(() => {
    const current = screenKey === '' ? [] : screenKey.split('|');
    const before = previous.current;
    previous.current = current;
    for (const peerId of current) {
      const name = peersStore.getState().peers.get(peerId)?.name;
      if (name !== undefined) names.current.set(peerId, name);
    }
    for (const peerId of current.filter((id) => !before.includes(id))) announce(latest.current.started(names.current.get(peerId) ?? peerId));
    for (const peerId of before.filter((id) => !current.includes(id))) {
      announce(latest.current.stopped(names.current.get(peerId) ?? peerId));
      names.current.delete(peerId);
    }
  }, [screenKey]);
}

/**
 * Active speaker for the stage, with hysteresis: the current speaker keeps the stage while they talk; it changes only once
 * they fall silent and somebody else is talking (the most recent one to start). After everybody stops, the last speaker is
 * remembered. Driven by a store subscription, not a selector, so audio-level updates re-render nothing here; `setSpeaker`
 * runs only when the speaker actually changes.
 */
function useActiveSpeaker(enabled: boolean): string | null {
  const [speaker, setSpeaker] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let order: string[] = []; // speaking peers, oldest start first
    let current: string | null = null;
    const evaluate = (state: PeersState): void => {
      const now = new Set<string>();
      for (const peer of state.peers.values()) if (peer.speaking) now.add(peer.peerId);
      order = [...order.filter((id) => now.has(id)), ...[...now].filter((id) => !order.includes(id))];
      if ((current === null || !now.has(current)) && order.length > 0) {
        const next = order[order.length - 1] ?? null;
        if (next !== current) {
          current = next;
          setSpeaker(next);
        }
      }
    };
    evaluate(peersStore.getState());
    return peersStore.subscribe(evaluate);
  }, [enabled]);
  return speaker;
}

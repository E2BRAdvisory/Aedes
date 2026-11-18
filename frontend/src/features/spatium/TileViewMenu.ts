import { useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { viewServices } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import { settingsStore, useSettingsStore, type ObjectFit, type ParticipantView } from '../../store/settingsStore';
import { viewStore } from '../../store/viewStore';
import { announce } from '../../ui';
import { fromScreenCameraMode, percentToVolume, stepZoom, toScreenCameraMode, volumeToPercent, ZOOM_MAX, ZOOM_MIN, type ScreenCameraMode } from './layouts';
import type { TileDescriptor } from './layout';
import type { TileMenuItem } from './TileMenu';

interface CacheEntry {
  key: string;
  items: readonly TileMenuItem[];
}

/** Concatenates tile-menu providers (moderation, view, ...) keeping the identity of the result while the parts keep theirs. */
export function composeTileMenuItems(
  ...providers: ReadonlyArray<((tile: TileDescriptor) => readonly TileMenuItem[] | undefined) | undefined>
): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const cache = new Map<string, { parts: readonly (readonly TileMenuItem[])[]; merged: readonly TileMenuItem[] }>();
  return (tile) => {
    const parts = providers.map((provider) => provider?.(tile)).filter((part): part is readonly TileMenuItem[] => part !== undefined && part.length > 0);
    if (parts.length === 0) {
      cache.delete(tile.id);
      return undefined;
    }
    if (parts.length === 1) return parts[0];
    const hit = cache.get(tile.id);
    if (hit && hit.parts.length === parts.length && hit.parts.every((part, i) => part === parts[i])) return hit.merged;
    const merged = parts.flatMap((part, partIndex) => part.map((item, i) => (i === 0 && partIndex > 0 ? { ...item, separatorBefore: true } : item)));
    cache.set(tile.id, { parts, merged });
    return merged;
  };
}

/**
 * `Grid.tileMenuItems` provider with the view entries of P5-T21: focus, zoom in/out, view mode, object-fit, the
 * screen + camera layout (screen tiles), mirror / privacy blur / hide me (own camera) and the volume of a remote peer.
 * Compose it with the moderation provider through `composeTileMenuItems`. Arrays keep their identity per tile while
 * the state they show is unchanged.
 */
export function useTileViewMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, epoch } = useI18n();
  const view = useSettingsStore(
    useShallow((s) => ({ mode: s.participantView, fit: s.videoObjectFit, mirror: s.mirrorSelfVideo, layout: s.screenCameraLayout })),
  );
  const state = useStore(
    viewStore,
    useShallow((s) => ({ focused: s.focusedTile, hideSelf: s.hideSelf, zoom: JSON.stringify(s.zoom) })),
  );
  // volumes of the remote peers and the own privacy flag: a change re-evaluates the provider, nothing else does
  const peersSignature = useStore(
    peersStore,
    useShallow((s) => [`${s.self?.peerId ?? ''}|${s.self?.status.privacy === true ? 1 : 0}`, ...[...s.peers.values()].map((p) => `${p.peerId}|${p.localVolume}`)]),
  );
  const [cache] = useState(() => new Map<string, CacheEntry>());

  return useMemo(() => {
    const present = new Set(peersSignature.map((entry) => entry.split('|')[0]));
    for (const id of [...cache.keys()]) if (!present.has(id.slice(0, id.lastIndexOf(':')))) cache.delete(id);
    const zoom = JSON.parse(state.zoom) as Record<string, number>;
    return (tile: TileDescriptor): readonly TileMenuItem[] | undefined => {
      const peers = peersStore.getState();
      const peer = tile.self ? peers.self : peers.peers.get(tile.peerId);
      if (!peer) return undefined;
      const scale = zoom[tile.id] ?? 1;
      const volume = tile.self ? 1 : peer.localVolume;
      const key = [tile.id, epoch, view.mode, view.fit, view.mirror, view.layout, state.focused === tile.id, state.hideSelf, scale, volume, peer.status.privacy].join('|');
      const hit = cache.get(tile.id);
      if (hit?.key === key) return hit.items;
      const items = buildItems({ t, tile, scale, volume, privacy: peer.status.privacy, ...view, focused: state.focused === tile.id });
      cache.set(tile.id, { key, items });
      return items;
    };
  }, [t, epoch, view, state, peersSignature, cache]);
}

interface BuildInput {
  t: ReturnType<typeof useI18n>['t'];
  tile: TileDescriptor;
  scale: number;
  volume: number;
  privacy: boolean;
  mode: ParticipantView;
  fit: ObjectFit;
  mirror: boolean;
  layout: 'overlay' | 'side' | 'stack';
  focused: boolean;
}

function buildItems({ t, tile, scale, volume, privacy, mode, fit, mirror, layout, focused }: BuildInput): readonly TileMenuItem[] {
  const items: TileMenuItem[] = [];
  const push = (item: TileMenuItem, separate = false): void => {
    items.push(separate ? { ...item, separatorBefore: true } : item);
  };

  push({
    id: 'view.focus',
    label: focused ? t('Leave focus mode', { ns: 'buttons' }) : t('Focus on this tile', { ns: 'buttons' }),
    onSelect: () => {
      viewStore.getState().focus(focused ? null : tile.id);
    },
  });
  push({
    id: 'view.zoomIn',
    label: t('Zoom in', { ns: 'buttons' }),
    keepOpen: true,
    disabled: scale >= ZOOM_MAX,
    onSelect: () => {
      viewStore.getState().setZoom(tile.id, stepZoom(viewStore.getState().zoom[tile.id] ?? 1, 'in'));
    },
  });
  push({
    id: 'view.zoomOut',
    label: t('Zoom out', { ns: 'buttons' }),
    keepOpen: true,
    disabled: scale <= ZOOM_MIN,
    onSelect: () => {
      viewStore.getState().setZoom(tile.id, stepZoom(viewStore.getState().zoom[tile.id] ?? 1, 'out'));
    },
  });

  if (tile.kind === 'cam' && !tile.self) {
    push(
      {
        id: 'view.volume',
        kind: 'slider',
        label: t('Volume', { ns: 'labels' }),
        onSelect: () => undefined,
        slider: {
          value: volumeToPercent(volume),
          min: 0,
          max: 100,
          step: 5,
          valueText: (value) => t('{{percent}} percent', { ns: 'labels', vars: { percent: value } }),
          onValueChange: (value) => {
            peersStore.getState().setLocalVolume(tile.peerId, percentToVolume(value));
          },
        },
      },
      true,
    );
  }

  if (tile.kind === 'cam' && tile.self) {
    push(
      {
        id: 'view.mirror',
        kind: 'checkbox',
        checked: mirror,
        label: t('Mirror my video', { ns: 'labels' }),
        onSelect: () => {
          settingsStore.getState().set('mirrorSelfVideo', !mirror);
        },
      },
      true,
    );
    push({
      id: 'view.privacy',
      kind: 'checkbox',
      checked: privacy,
      label: t('Blur my video for others', { ns: 'labels' }),
      onSelect: () => {
        setOwnPrivacy(!privacy);
      },
    });
    push({
      id: 'view.hideMe',
      label: t('Hide my tile', { ns: 'labels' }),
      onSelect: () => {
        viewStore.getState().setHideSelf(true);
        announce(t('Your tile is hidden', { ns: 'toasts' }));
      },
    });
  }

  if (tile.kind === 'cam') {
    const fits: ReadonlyArray<[ObjectFit, string]> = [
      ['cover', t('Fill the tile (crop)', { ns: 'labels' })],
      ['contain', t('Fit inside the tile', { ns: 'labels' })],
      ['fill', t('Stretch', { ns: 'labels' })],
    ];
    fits.forEach(([value, label], index) => {
      push(
        {
          id: `view.fit.${value}`,
          kind: 'radio',
          group: 'fit',
          groupLabel: t('Video fit', { ns: 'labels' }),
          checked: fit === value,
          label,
          onSelect: () => {
            settingsStore.getState().set('videoObjectFit', value);
          },
        },
        index === 0,
      );
    });
  }

  if (tile.kind === 'screen') {
    const current = toScreenCameraMode(layout);
    const modes: ReadonlyArray<[ScreenCameraMode, string]> = [
      ['separate', t('Screen and camera separate', { ns: 'labels' })],
      ['pip', t('Camera floating over the screen', { ns: 'labels' })],
      ['split', t('Screen and camera side by side', { ns: 'labels' })],
    ];
    modes.forEach(([value, label], index) => {
      push(
        {
          id: `view.screenCamera.${value}`,
          kind: 'radio',
          group: 'screenCamera',
          groupLabel: t('Screen and camera layout', { ns: 'labels' }),
          checked: current === value,
          label,
          onSelect: () => {
            settingsStore.getState().set('screenCameraLayout', fromScreenCameraMode(value));
          },
        },
        index === 0,
      );
    });
  }

  const modes: ReadonlyArray<[ParticipantView, string]> = [
    ['auto', t('Automatic', { ns: 'labels' })],
    ['grid', t('Grid', { ns: 'labels' })],
    ['speaker', t('Active speaker', { ns: 'labels' })],
    ['sidebar', t('Sidebar', { ns: 'labels' })],
  ];
  modes.forEach(([value, label], index) => {
    push(
      {
        id: `view.mode.${value}`,
        kind: 'radio',
        group: 'mode',
        groupLabel: t('Participant view', { ns: 'labels' }),
        checked: mode === value,
        label,
        onSelect: () => {
          settingsStore.getState().set('participantView', value);
        },
      },
      index === 0,
    );
  });
  return items;
}

/** Blur of the own tile: shown at once, published as `peer.status{privacy}`; a failed publish restores the previous value. */
export function setOwnPrivacy(on: boolean): void {
  const self = peersStore.getState().self;
  if (!self) return;
  const previous = self.status.privacy;
  peersStore.getState().applyChanges(self.peerId, { media: { privacy: on } });
  viewServices.commands.setPrivacy(on).catch(() => {
    const current = peersStore.getState().self;
    if (current?.peerId === self.peerId && current.status.privacy === on) peersStore.getState().applyChanges(self.peerId, { media: { privacy: previous } });
  });
}

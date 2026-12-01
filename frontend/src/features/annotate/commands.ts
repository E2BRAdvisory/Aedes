/**
 * Commands that open and close the annotation mode, and the tile-menu entry that does it. The overlay (`AnnotateOverlay`) reads
 * `collabStore.annotate`: `active` and `ownerPeerId` say which screen is being annotated.
 */
import { useMemo } from 'react';

import { useI18n } from '../../i18n/react';
import { collabStore, useCollabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import type { TileDescriptor } from '../spatium/layout';
import type { TileMenuItem } from '../spatium/TileMenu';

/** Turns the annotation mode on for the screen of `ownerPeerId` (it replaces the one on another screen). */
export function startAnnotating(ownerPeerId: string): void {
  collabStore.getState().setAnnotate({ active: true, ownerPeerId });
}

export function stopAnnotating(): void {
  collabStore.getState().setAnnotate({ active: false, ownerPeerId: null });
}

export function isAnnotating(ownerPeerId: string): boolean {
  const a = collabStore.getState().annotate;
  return a.active && a.ownerPeerId === ownerPeerId;
}

/**
 * `Grid.tileMenuItems` provider with the annotation entry: on a SCREEN tile it starts or stops annotating that screen. Compose it with
 * the other providers through `composeTileMenuItems`. The array keeps its identity per tile and state.
 *
 * The provider is a NEW function when the screen being annotated changes (the toolbar closes it, Escape, the screen stops): that is what
 * makes the grid ask again, so the entry says "Stop annotating" or "Annotate this screen" and never a stale label.
 */
export function useAnnotateTileMenuItems(): (tile: TileDescriptor) => readonly TileMenuItem[] | undefined {
  const { t, epoch } = useI18n();
  const annotated = useCollabStore((s) => (s.annotate.active ? s.annotate.ownerPeerId : null));
  return useMemo(() => {
    const cache = new Map<string, { on: boolean; epoch: number; items: readonly TileMenuItem[] }>();
    return (tile: TileDescriptor): readonly TileMenuItem[] | undefined => {
      if (tile.kind !== 'screen' || roomStore.getState().selfPeerId === null) return undefined;
      const on = annotated === tile.peerId;
      const hit = cache.get(tile.id);
      if (hit?.on === on && hit.epoch === epoch) return hit.items;
      const items: readonly TileMenuItem[] = [
        {
          id: 'annotate.toggle',
          label: on ? t('Stop annotating', { ns: 'buttons' }) : t('Annotate this screen', { ns: 'buttons' }),
          onSelect: () => {
            if (isAnnotating(tile.peerId)) stopAnnotating();
            else startAnnotating(tile.peerId);
          },
        },
      ];
      cache.set(tile.id, { on, epoch, items });
      return items;
    };
    // `t` changes with `epoch`; the provider is rebuilt when the language does
  }, [t, epoch, annotated]);
}

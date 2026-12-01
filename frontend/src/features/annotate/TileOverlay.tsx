import { useEffect, useState } from 'react';

import { findTileVideo } from '../spatium/tileVideo';
import { useCollabStore } from '../../store/collabStore';
import { useViewStore, viewStore } from '../../store/viewStore';
import { AnnotateOverlay } from './Overlay';

export interface AnnotateTileOverlayProps {
  /** `tile.id` of the shared-screen tile the overlay is drawn in (the `data-tile-id` of the tile). */
  tileId: string;
  /** peerId of the sharer (`tile.peerId`). */
  ownerPeerId: string;
}

/**
 * What the room hands to `Spatium.screenOverlay`: the annotation overlay of one shared-screen tile. The grid gives the tile, not the
 * element that shows the picture, and the overlay needs that element to know the size of the picture (where the letterbox bars are):
 * it is found once the tile is committed (an effect), and again when the tile is rebuilt (a pin moves it to the stage: the tile, and
 * with it this component, is mounted anew).
 *
 * Zoom: the zoom and pan of a tile (P5-T21) transform the video but not the overlay, so annotating a zoomed picture would put the points
 * where the picture is not. While the mode is on for THIS screen the zoom of the tile is 1 and stays 1 (a pinch or the menu that raises it
 * is undone at once); the surface keeps the pointer and the wheel for itself (see `Overlay`).
 */
export function AnnotateTileOverlay({ tileId, ownerPeerId }: AnnotateTileOverlayProps) {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  useEffect(() => {
    setVideo(findTileVideo(tileId));
  }, [tileId]);
  const annotating = useCollabStore((s) => s.annotate.active && s.annotate.ownerPeerId === ownerPeerId);
  const zoom = useViewStore((s) => s.zoom[tileId] ?? 1);
  useEffect(() => {
    if (annotating && zoom !== 1) viewStore.getState().setZoom(tileId, 1);
  }, [annotating, zoom, tileId]);
  return <AnnotateOverlay ownerPeerId={ownerPeerId} video={video} />;
}

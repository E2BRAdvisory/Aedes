import { getMediaTools } from '../../app/services';

/** Documents to search: the page and, while open, the Document PiP window. */
function defaultRoots(): ParentNode[] {
  const roots: ParentNode[] = [document];
  const pip = getMediaTools().documentPip.getContainer();
  if (pip) roots.push(pip);
  return roots;
}

/** Finds the `<video>` of a tile through the DOM contract the tile exposes (`data-tile-id`), so no ref has to travel. */
export function findTileVideo(tileId: string, roots: readonly ParentNode[] = defaultRoots()): HTMLVideoElement | null {
  for (const root of roots) {
    for (const tile of Array.from(root.querySelectorAll('[data-sp-tile]'))) {
      if (tile.getAttribute('data-tile-id') === tileId) {
        const video = tile.querySelector('video');
        if (video) return video;
      }
    }
  }
  return null;
}

/** Every tile video in DOM order (room snapshot); the same tile shown in the PiP window is listed once. */
export function listTileVideos(roots: readonly ParentNode[] = defaultRoots()): HTMLVideoElement[] {
  const seen = new Set<string>();
  const out: HTMLVideoElement[] = [];
  for (const root of roots) {
    for (const tile of Array.from(root.querySelectorAll('[data-sp-tile]'))) {
      const id = tile.getAttribute('data-tile-id') ?? '';
      const video = tile.querySelector('video');
      if (video && !seen.has(id)) {
        seen.add(id);
        out.push(video);
      }
    }
  }
  return out;
}

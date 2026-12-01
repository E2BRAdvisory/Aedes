/**
 * The only module that names the `fabric` package. It is reached through `import()`, so esbuild puts Fabric (about 300 KiB
 * minified) in a chunk of its own that loads when a board is first opened, and not in the code the app starts with
 * (`tools/whiteboardBundle.test.ts` checks it on a real bundle).
 */
import type { FabricLike } from './fabricTypes';

/** Selection handles in brand colours (data: Fabric draws them on the canvas, outside the CSS of the app). */
const HANDLE_STYLE: Record<string, unknown> = {
  cornerColor: '#389882',
  cornerStrokeColor: '#F2EFE9',
  borderColor: '#389882',
  cornerStyle: 'circle',
  transparentCorners: false,
  cornerSize: 11,
  touchCornerSize: 28,
  padding: 4,
  borderScaleFactor: 1.5,
};

/**
 * Fabric 7 positions an object by its centre by default (`originX/originY: 'center'`, deprecated options); Fabric 6 and the whole
 * board model (tools, wire format, hub snapshots) place `left/top` at the top-left corner. The defaults are pinned back, so a rectangle
 * dragged from (10, 20) stays there and the objects that peers send (`originX: 'left'`) are read the same way.
 */
const ORIGIN_DEFAULTS: Record<string, unknown> = { originX: 'left', originY: 'top' };

let loading: Promise<FabricLike> | null = null;

/** Loads Fabric once; a failed load can be retried. */
export function loadFabric(): Promise<FabricLike> {
  loading ??= import('fabric').then(
    (module) => {
      const defaults = (module.FabricObject as unknown as { ownDefaults?: Record<string, unknown> }).ownDefaults;
      if (defaults) Object.assign(defaults, HANDLE_STYLE, ORIGIN_DEFAULTS);
      return module as unknown as FabricLike;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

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

let loading: Promise<FabricLike> | null = null;

/** Loads Fabric once; a failed load can be retried. */
export function loadFabric(): Promise<FabricLike> {
  loading ??= import('fabric').then(
    (module) => {
      const defaults = (module.FabricObject as unknown as { ownDefaults?: Record<string, unknown> }).ownDefaults;
      if (defaults) Object.assign(defaults, HANDLE_STYLE);
      return module as unknown as FabricLike;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

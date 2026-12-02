import { lazy, Suspense } from 'react';

import type { RoomQrProps } from './RoomQr';

// P6-T12: the code and its generator are a chunk of their own, fetched when a page first needs a QR code
const RoomQr = lazy(() => import('./RoomQr').then((m) => ({ default: m.RoomQr })));

/** `RoomQr` behind a lazy boundary, for pages that show it next to other content (the customise page). */
export function RoomQrLazy(props: RoomQrProps) {
  return (
    <Suspense fallback={null}>
      <RoomQr {...props} />
    </Suspense>
  );
}

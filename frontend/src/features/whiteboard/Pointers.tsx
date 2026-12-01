import { useCallback, useSyncExternalStore } from 'react';

import type { WbPointerView, WhiteboardApi } from '../../app/services';

const finite = (n: number): number => (Number.isFinite(n) ? n : 0);

function Pointer({ pointer, scale }: { pointer: WbPointerView; scale: number }) {
  const place = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return;
      el.style.setProperty('--ae-wb-x', `${String(finite(pointer.x) * scale)}px`);
      el.style.setProperty('--ae-wb-y', `${String(finite(pointer.y) * scale)}px`);
    },
    [pointer.x, pointer.y, scale],
  );
  return (
    <div ref={place} className="ae-wb__pointer" data-peer={pointer.peerId}>
      <span className="ae-wb__pointer-dot" aria-hidden="true" />
      {pointer.name !== '' && <span className="ae-wb__pointer-name">{pointer.name}</span>}
    </div>
  );
}

/**
 * The pointers of the other participants over the board. The model keeps them (20 per second at most, gone after 3 s of silence,
 * gone with the peer, gone when the names are switched off) and the names come from the server-attested peers; this only draws
 * them, in board coordinates scaled to the display. Names are text, never markup.
 */
export function Pointers({ api, scale }: { api: WhiteboardApi; scale: number }) {
  const pointers = useSyncExternalStore((listener) => api.pointers.subscribe(listener), () => api.pointers.getSnapshot(), () => api.pointers.getSnapshot());
  return (
    <div className="ae-wb__pointers" aria-hidden="true">
      {pointers.map((p) => (
        <Pointer key={p.peerId} pointer={p} scale={scale} />
      ))}
    </div>
  );
}

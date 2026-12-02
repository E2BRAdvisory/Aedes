import { useEffect, useRef } from 'react';

import { uiStore } from '../../../store/uiStore';

/** `chat=1` of the join link: the drawer opens on the Chat tab the first time the room is joined (and never again on its own). */
export function useOpenChatOnJoin(wanted: boolean | undefined, connection: string): void {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || connection !== 'joined') return;
    done.current = true;
    if (wanted === true) uiStore.getState().openTabularium('chat');
  }, [wanted, connection]);
}

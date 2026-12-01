import { useMemo } from 'react';

import { pollLimitsOf, type PollLimits } from '../../app/services';
import { useRoomStore } from '../../store/roomStore';

/** The ceilings of this room (`session.welcome.limits`), the protocol constants until the welcome arrives. */
export function usePollLimits(): PollLimits {
  const limits = useRoomStore((s) => s.serverInfo?.limits);
  return useMemo(() => pollLimitsOf(limits), [limits]);
}

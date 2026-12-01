import { createElement, useMemo, useSyncExternalStore } from 'react';

import { getVoice, subscribeVoiceEngine } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { MicIcon } from '../../ui/icons';
import type { MoreMenuSlot } from '../instrumenta';
import { openVoicePanel } from './VoicePanel';

/**
 * The "Voice commands" entry of the More menu: pressed while the listening is on, opens the panel (the switch there is what turns it
 * on, so the privacy sentence is always read first). Hidden where the browser cannot recognise speech, and outside a room visit.
 */
export function useVoiceMoreSlot(): MoreMenuSlot {
  const { t } = useI18n();
  const supported = useSyncExternalStore(subscribeVoiceEngine, () => getVoice().supported());
  const on = useCollabStore((s) => s.voice.enabled);
  return useMemo(
    () => ({
      id: 'voice',
      label: t('Voice commands', { ns: 'buttons' }),
      icon: createElement(MicIcon, { size: 16 }),
      pressed: on,
      visible: supported,
      onSelect: openVoicePanel,
    }),
    [t, on, supported],
  );
}

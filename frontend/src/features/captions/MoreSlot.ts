import { useMemo, createElement } from 'react';

import { getCaptions } from '../../app/services';
import type { Features } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { CaptionsIcon } from '../../ui/icons';
import type { MoreMenuSlot } from '../instrumenta';
import { openCaptionsStart } from './StartDialog';

/**
 * The "Live captions" entry of the More menu: a toggle that is pressed while the local capture runs (selecting it then stops the
 * user's own captions) and opens the start dialog otherwise. Hidden when the server turns both engines off (Web Speech and Whisper), and
 * when this browser cannot caption with either and the user cannot ask the room (a presenter can: the others' browsers do the recognition).
 */
export function useCaptionsMoreSlot(): MoreMenuSlot {
  const { t } = useI18n();
  const active = useCollabStore((s) => s.captions.capture === 'listening' || s.captions.capture === 'paused');
  const role = useRoomStore((s) => s.role);
  // the welcome of an older or partial server may not carry the block: absent means "not switched off"
  const offered = useRoomStore((s) => {
    const feature: Features['captions'] | undefined = s.serverInfo?.features.captions;
    // Whisper does not count in a room sealed with `#clavis` (the selector re-runs when the key arrives)
    return feature === undefined ? undefined : feature.webSpeech || (feature.whisper.enabled && !getCaptions().e2ee());
  });
  const engines = getCaptions().engines();
  const usable = engines.webspeech || engines.whisper || role === 'host' || role === 'presenter';
  return useMemo(
    () => ({
      id: 'captions',
      label: t('Live captions', { ns: 'buttons' }),
      icon: createElement(CaptionsIcon, { size: 16 }),
      pressed: active,
      visible: usable && offered !== false,
      onSelect: () => {
        if (active) getCaptions().stopLocal(); // the engine of the visit as of the click, not as of the render
        else openCaptionsStart();
      },
    }),
    [t, active, usable, offered],
  );
}

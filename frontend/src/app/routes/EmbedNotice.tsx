import { useMemo, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { embed } from '../services';
import './embedPages.css';

/**
 * Shown inside the room when the page that frames it withholds the camera and/or the microphone (the `allow` attribute of
 * its iframe or its Permissions-Policy): capture would fail, so the participant is told once and can still listen and chat.
 * Nothing is rendered outside a frame or when the browser cannot tell.
 */
export function EmbedNotice() {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  const blocked = useMemo(() => (embed.isFramed() ? embed.blockedMedia() : []), []);
  if (dismissed || blocked.length === 0) return null;
  const both = blocked.length === 2;
  const text = both
    ? t('The page that embeds this room blocks the camera and the microphone. You can still listen and chat.')
    : blocked[0] === 'camera'
      ? t('The page that embeds this room blocks the camera. You can still use the microphone, listen and chat.')
      : t('The page that embeds this room blocks the microphone. You can still use the camera, listen and chat.');
  return (
    <div className="ae-embed-notice" role="status">
      <span>{text}</span>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setDismissed(true);
        }}
      >
        {t('Dismiss', { ns: 'buttons' })}
      </Button>
    </div>
  );
}

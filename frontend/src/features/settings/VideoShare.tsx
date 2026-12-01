import { useState } from 'react';

import { getPlayer, type PlayerApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { Button } from '../../ui/Button';
import { toastQueue } from '../../ui/toastQueue';
import { usePlayerSharingAvailable } from '../player/commands';
import { ShareVideoForm } from '../player/ShareVideoForm';
import './VideoShare.css';

export interface VideoShareProps {
  /** Player commands; the registered ones by default. Test seam. */
  api?: PlayerApi;
}

/**
 * "Share a video" card of the settings: the same link / recipient form as the share dialog, plus the state of the room player
 * with a button that closes it for everybody. When the server has the player off (`features.player`) the card says so and
 * offers nothing.
 */
export function VideoShare({ api }: VideoShareProps) {
  const { t, translateError } = useI18n();
  const available = usePlayerSharingAvailable();
  const open = useCollabStore((s) => s.player.open && s.player.scope === 'room');
  const [closing, setClosing] = useState(false);
  const commands = api ?? getPlayer();

  const close = (): void => {
    if (closing) return;
    setClosing(true);
    void commands.close().then((outcome) => {
      setClosing(false);
      if (!outcome.ok) toastQueue.push({ kind: 'error', message: translateError(outcome.code) });
    });
  };

  return (
    <section className="vshare" aria-labelledby="vshare-title">
      <h2 id="vshare-title" className="vshare__title">
        {t('Share a video', { ns: 'labels' })}
      </h2>
      <p className="vshare__hint">{t('Everyone in the room, or one person, will see it in a player.', { ns: 'labels' })}</p>
      {available ? <ShareVideoForm {...(api === undefined ? {} : { api })} /> : <p className="vshare__off">{t('Sharing a video is turned off on this server.', { ns: 'labels' })}</p>}
      {open && (
        <div className="vshare__state" role="status">
          <span>{t('A video is playing in the room.', { ns: 'labels' })}</span>
          <Button size="sm" variant="secondary" onClick={close} loading={closing}>
            {t('Close for everyone', { ns: 'buttons' })}
          </Button>
        </div>
      )}
    </section>
  );
}

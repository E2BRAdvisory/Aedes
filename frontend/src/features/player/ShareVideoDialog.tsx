import { useEffect, useRef } from 'react';

import type { PlayerApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Dialog } from '../../ui/Dialog';
import { shareVideoStore, useShareVideoRequest } from './shareState';
import { ShareVideoForm } from './ShareVideoForm';

export interface ShareVideoDialogProps {
  /** Player commands; the registered ones by default. Test seam. */
  api?: PlayerApi;
}

/**
 * "Share a video" dialog. It is opened from anywhere with `openShareVideoDialog({ url?, targetPeerId? })` (tile menu entry
 * "Share a video with {{name}}…", the chat) and mounted once in the room. Escape and the close button dismiss it; the focus
 * goes to the link field and returns to the opener on close. It closes itself once the server accepted the share.
 */
export function ShareVideoDialog({ api }: ShareVideoDialogProps) {
  const { t } = useI18n();
  const request = useShareVideoRequest();
  const inputRef = useRef<HTMLInputElement>(null);
  // leaving the room (the page unmounts) must not leave an open request behind for the next room
  useEffect(
    () => () => {
      shareVideoStore.getState().close();
    },
    [],
  );
  if (request === null) return null;
  const close = (): void => {
    shareVideoStore.getState().close();
  };
  return (
    <Dialog
      open
      size="sm"
      title={t('Share a video', { ns: 'dialogs' })}
      description={t('Everyone in the room, or one person, will see it in a player.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={close}
      initialFocusRef={inputRef}
    >
      {/* keyed by the request: a second open starts from its own prefill */}
      <ShareVideoForm
        key={`${request.targetPeerId ?? ''}|${request.url ?? ''}`}
        initialUrl={request.url ?? ''}
        initialTarget={request.targetPeerId ?? ''}
        onShared={close}
        inputRef={inputRef}
        {...(api === undefined ? {} : { api })}
      />
    </Dialog>
  );
}
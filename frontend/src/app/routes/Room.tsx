import { useEffect } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore, type RoomConnection } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import type { JoinParams } from '../joinParams';
import { clearJoinToken } from '../joinToken';
import { navigate } from '../navigation';
import { getRoomSession } from '../services';

export interface RoomProps {
  request: JoinParams;
}

/**
 * Room page: Limen (header), Spatium (video grid), Instrumenta (dock), Tabularium (chat and files drawer).
 * The zones below are minimal placeholders; their features (P4-T14, P4-T16, ...) replace them.
 */
export function Room({ request }: RoomProps) {
  const { t } = useI18n();
  const connection = useRoomStore((s) => s.connection);
  const statusLabel = (c: RoomConnection): string => {
    switch (c) {
      case 'idle':
        return t('Idle');
      case 'connecting':
        return t('Connecting');
      case 'joined':
        return t('Connected');
      case 'resuming':
        return t('Reconnecting');
      case 'lobby':
        return t('Waiting for the host');
      case 'denied':
        return t('Access denied');
      case 'ended':
        return t('Call ended');
    }
  };

  // Start in an effect and leave in its cleanup: back navigation and unmount release the whole mesh.
  useEffect(() => {
    const session = getRoomSession();
    // `request.token` was bound to this room by JoinFlow (a token of another room never gets here).
    session?.start(request);
    return () => {
      session?.leave();
      clearJoinToken();
    };
  }, [request]);

  useEffect(() => {
    document.title = request.roomId;
  }, [request.roomId]);

  return (
    <div className="ae-room">
      <header className="ae-room__limen">
        <span className="ae-room__slug" aria-label={t('Room name')}>
          {request.roomId}
        </span>
        <span className="ae-room__state" role="status">
          {statusLabel(connection)}
        </span>
      </header>
      <main id="main" tabIndex={-1} className="ae-room__spatium" aria-label={t('Participants')} />
      <nav className="ae-room__instrumenta" aria-label={t('Call controls')}>
        <Button
          variant="danger"
          onClick={() => {
            navigate('/');
          }}
        >
          {t('Leave', { ns: 'buttons' })}
        </Button>
      </nav>
      <aside className="ae-room__tabularium" aria-label={t('Chat and files')} />
    </div>
  );
}

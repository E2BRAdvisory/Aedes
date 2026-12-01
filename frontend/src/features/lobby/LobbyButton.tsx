import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { UsersIcon } from '../../ui/icons';
import { canModerate } from '../moderation/permissions';
import './lobby.css';
import { useLobbyAlerts } from './alerts';
import { PANEL_LOBBY } from './panel';

/**
 * The lobby entry of the Limen header, for presenter-level users when the server has the lobby: opens the panel and carries the number of
 * people waiting (a badge, and the same count in the accessible name: never colour alone). It also raises the alerts for a NEW waiter
 * (sound, toast) and so stays mounted for the whole visit even when it draws nothing.
 */
export function LobbyButton() {
  const { t } = useI18n();
  const role = useRoomStore((s) => s.role);
  const entries = useRoomStore((s) => s.lobbyWaiting);
  const available = useRoomStore((s) => s.serverInfo?.features.lobby === true);
  const allowed = canModerate(role) && available;
  useLobbyAlerts(entries, allowed);
  if (!allowed) return null;
  const count = entries.length;
  return (
    <Button
      variant="secondary"
      size="sm"
      startIcon={<UsersIcon />}
      className="ae-lobby-button"
      data-waiting={count > 0 ? 'true' : undefined}
      aria-label={count > 0 ? t('Lobby: {{count}} waiting', { ns: 'labels', vars: { count } }) : t('Lobby', { ns: 'buttons' })}
      onClick={() => {
        uiStore.getState().open(PANEL_LOBBY);
      }}
    >
      {t('Lobby', { ns: 'buttons' })}
      {count > 0 && (
        <span className="ae-lobby-button__badge" aria-hidden="true">
          {count}
        </span>
      )}
    </Button>
  );
}

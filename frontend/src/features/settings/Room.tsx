import { useState } from 'react';

import { clavisService, getCaptions, lobby, moderation, settingsServices } from '../../app/services';
import { useI18n } from '../../i18n/react';
import type { Features } from '../../core/signaling/protocol.gen';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { Button, Switch } from '../../ui';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { openCaptionsStart } from '../captions';
import { refusalText } from '../captions/errors';
import { roomWide, runOnce } from '../moderation/actions';
import { buildInviteLink } from '../limen/inviteLink';
import { openModerationDialog } from '../moderation/dialogState';
import { canModerate } from '../moderation/permissions';
import { SettingsRow, SettingsSection } from './fields';

export interface RoomSettingsProps {
  /** Opens the mail client with a `mailto:` address. Default: `window.location.assign`. Test seam. */
  openMail?: (url: string) => void;
}

const EMAIL = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]+$/;

/** `mailto:` URL of an invitation; `to` is optional (the person writes the address in the mail client). */
export function buildMailto(to: string, subject: string, body: string): string {
  const query = `subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return `mailto:${to === '' ? '' : encodeURIComponent(to).replace(/%40/g, '@')}?${query}`;
}

function Invite({ openMail }: RoomSettingsProps) {
  const { t } = useI18n();
  const slug = useRoomStore((s) => s.mainRoomId ?? s.roomId);
  const keyed = useRoomStore((s) => s.clavis.enabled);
  const [to, setTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (slug === null) return null;

  // A room with an end-to-end key has the key in the link: that link is copied to the clipboard on purpose, and never put in a mail
  // address, a mail body or any other place that this page builds for you.
  if (keyed) {
    const copy = (): void => {
      const link = buildInviteLink(window.location.origin, slug, clavisService.shareFragment());
      // `navigator.clipboard` is missing in an insecure context: that throws here, not as a rejected promise
      Promise.resolve()
        .then(() => navigator.clipboard.writeText(link))
        .then(
          () => {
            toastQueue.push({ kind: 'success', message: t('Invite link copied', { ns: 'toasts' }) });
          },
          () => {
            toastQueue.push({ kind: 'error', message: t('Copying did not work. Use the room name at the top of the page.', { ns: 'toasts' }) });
          },
        );
    };
    return (
      <SettingsSection id="room-invite" title={t('Invite', { ns: 'labels' })} hint={t('This room is end-to-end protected: the invite link carries the key, so it is not put in an email for you. Copy it and send it yourself.', { ns: 'labels' })}>
        <div className="st-actions">
          <Button onClick={copy}>{t('Copy invite link', { ns: 'buttons' })}</Button>
        </div>
      </SettingsSection>
    );
  }

  const send = (): void => {
    const address = to.trim();
    if (address !== '' && !EMAIL.test(address)) {
      setError(t('That email address does not look right.', { ns: 'labels' }));
      return;
    }
    setError(null);
    const link = buildInviteLink(window.location.origin, slug, '');
    const url = buildMailto(
      address,
      t('Invitation to the room {{slug}}', { ns: 'labels', vars: { slug } }),
      `${t('Join me in the room {{slug}}:', { ns: 'labels', vars: { slug } })}\n${link}`,
    );
    (openMail ?? ((u: string) => { window.location.assign(u); }))(url);
  };

  return (
    <SettingsSection id="room-invite" title={t('Invite', { ns: 'labels' })} hint={t('Opens your mail program with the link to this room.', { ns: 'labels' })}>
      <div className="st-form">
        <label className="st-field">
          {t('Email address (optional)', { ns: 'labels' })}
          <input
            className="st-input"
            type="email"
            value={to}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error === null ? undefined : true}
            onChange={(event) => {
              setTo(event.target.value);
              setError(null);
            }}
          />
        </label>
        <Button onClick={send}>{t('Send invitation', { ns: 'buttons' })}</Button>
      </div>
      {error === null ? null : (
        <p className="st-status" role="alert" data-tone="error">
          {error}
        </p>
      )}
    </SettingsSection>
  );
}

/**
 * Settings tab "Room" (host and presenters only): who may come in (room lock, join lock, lobby), what everyone does (mute, cameras,
 * screens, noise suppression, captions, remove everyone), the email invitation and the list of active rooms. The hub decides every
 * request: a switch shows the state the server reports (`room.updated`), a refusal is a toast with the stable error text.
 */
export function RoomSettings({ openMail }: RoomSettingsProps) {
  const i18n = useI18n();
  const { t, translateError } = i18n;
  const role = useRoomStore((s) => s.role);
  const locked = useRoomStore((s) => s.locked);
  const joinLocked = useRoomStore((s) => s.joinLocked);
  const lobbyEnabled = useRoomStore((s) => s.lobbyEnabled);
  const features = useRoomStore((s) => s.serverInfo?.features);
  const captionsRunning = useCollabStore((s) => s.captions.running);
  const [busy, setBusy] = useState<'join' | 'lobby' | null>(null);

  if (!canModerate(role)) {
    return (
      <div className="st-panel">
        <p className="st-status" role="status">
          {t('Only the host and the presenters can change these settings.', { ns: 'labels' })}
        </p>
      </div>
    );
  }

  const toggle = (which: 'join' | 'lobby', next: boolean): void => {
    if (busy !== null) return;
    setBusy(which);
    const send = which === 'join' ? () => moderation.setJoinLock(next) : () => lobby.setEnabled(next); // W15 integration: the lobby facade of P5-T12
    const message =
      which === 'join'
        ? next ? t('Joining is locked', { ns: 'toasts' }) : t('Joining is open again', { ns: 'toasts' })
        : next ? t('The lobby is on', { ns: 'toasts' }) : t('The lobby is off', { ns: 'toasts' });
    void runOnce(which, send, () => ({ kind: 'success', message }), i18n).finally(() => {
      setBusy(null);
    });
  };

  const noiseForAll = (enabled: boolean): void => {
    void runOnce(
      enabled ? 'nsAllOn' : 'nsAllOff',
      () => settingsServices.setNoiseSuppressionForAll(enabled),
      () => ({ kind: 'success', message: enabled ? t('Noise suppression asked on for everyone', { ns: 'toasts' }) : t('Noise suppression asked off for everyone', { ns: 'toasts' }) }),
      i18n,
    );
  };

  const stopCaptions = (): void => {
    void getCaptions()
      .stopForEveryone()
      .then((result) => {
        if (result.ok) announce(t('Captions stopped for everyone', { ns: 'toasts' }));
        else toastQueue.push({ kind: 'error', message: refusalText({ t, translateError }, result.code) });
      });
  };

  // the welcome of an older or partial server may not carry the block: absent means "not switched off"
  const captions: Features['captions'] | undefined = features?.captions;
  const captionsOffered = captions?.webSpeech !== false;

  return (
    <div className="st-panel">
      <SettingsSection id="room-access" title={t('Access', { ns: 'labels' })}>
        <SettingsRow label={t('Room lock', { ns: 'labels' })} hint={locked ? t('A password is needed to join.', { ns: 'labels' }) : t('Anyone with the link can join.', { ns: 'labels' })}>
          <Button
            size="sm"
            onClick={() => {
              openModerationDialog({ kind: 'roomLock' });
            }}
          >
            {locked ? t('Room lock…', { ns: 'buttons' }) : t('Lock room…', { ns: 'buttons' })}
          </Button>
        </SettingsRow>
        <SettingsRow label={t('Lock joining', { ns: 'buttons' })} hint={t('While it is on, nobody new can join.', { ns: 'labels' })}>
          <Switch aria-label={t('Lock joining', { ns: 'buttons' })} checked={joinLocked} disabled={busy !== null} onCheckedChange={(on) => { toggle('join', on); }} />
        </SettingsRow>
        {features?.lobby === true && (
          <SettingsRow label={t('Lobby', { ns: 'labels' })} hint={t('New participants wait until you let them in. Turning it off lets everyone in.', { ns: 'labels' })}>
            <Switch aria-label={t('Lobby', { ns: 'labels' })} checked={lobbyEnabled} disabled={busy !== null} onCheckedChange={(on) => { toggle('lobby', on); }} />
          </SettingsRow>
        )}
      </SettingsSection>

      <SettingsSection id="room-everyone" title={t('Everyone in the room', { ns: 'labels' })}>
        <div className="st-actions">
          <Button size="sm" onClick={() => { void roomWide('muteAll', i18n); }}>{t('Mute everyone', { ns: 'buttons' })}</Button>
          <Button size="sm" onClick={() => { void roomWide('hideAll', i18n); }}>{t('Turn off every camera', { ns: 'buttons' })}</Button>
          <Button size="sm" onClick={() => { void roomWide('stopScreenAll', i18n); }}>{t('Stop every screen share', { ns: 'buttons' })}</Button>
        </div>
        <SettingsRow label={t('Noise suppression', { ns: 'labels' })} hint={t('Asks every participant to turn it on or off; each browser applies it.', { ns: 'labels' })}>
          <Button size="sm" onClick={() => { noiseForAll(true); }}>{t('Turn on for everyone', { ns: 'buttons' })}</Button>
          <Button size="sm" onClick={() => { noiseForAll(false); }}>{t('Turn off for everyone', { ns: 'buttons' })}</Button>
        </SettingsRow>
        {captionsOffered && (
          <SettingsRow label={t('Live captions', { ns: 'labels' })} hint={captionsRunning ? t('Captions are on for the room.', { ns: 'labels' }) : t('Asks every participant to caption their voice.', { ns: 'labels' })}>
            {captionsRunning ? (
              <Button size="sm" onClick={stopCaptions}>{t('Stop captions for everyone', { ns: 'buttons' })}</Button>
            ) : (
              <Button size="sm" onClick={openCaptionsStart}>{t('Start captions for everyone…', { ns: 'buttons' })}</Button>
            )}
          </SettingsRow>
        )}
        <div className="st-actions">
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              openModerationDialog({ kind: 'ejectAll' });
            }}
          >
            {t('Remove everyone…', { ns: 'buttons' })}
          </Button>
        </div>
      </SettingsSection>

      <Invite {...(openMail === undefined ? {} : { openMail })} />

      <SettingsSection id="room-active" title={t('Active rooms', { ns: 'labels' })} hint={t('See which rooms are in use on this server, if the operator allows it.', { ns: 'labels' })}>
        <p>
          <a className="st-link" href="/activeRooms" target="_blank" rel="noopener noreferrer">
            {t('Open the list of active rooms', { ns: 'labels' })}
          </a>
        </p>
      </SettingsSection>
    </div>
  );
}

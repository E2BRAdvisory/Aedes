import { useCallback, useEffect, useState } from 'react';
import { useStore } from 'zustand';

import type { LobbyEntry } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Switch } from '../../ui/Switch';
import { CheckIcon, XIcon } from '../../ui/icons';
import { ConfirmDialog } from '../moderation/ConfirmDialog';
import { canModerate } from '../moderation/permissions';
import { initialsOf, isSafeImageSrc } from '../spatium';
import './lobby.css';
import { admit, admitAll, decline, declineAll, pendingKeys, setLobby, whenSettled } from './actions';
import { PANEL_LOBBY } from './panel';
import { formatWait } from './time';
import { useNow } from './useNow';

/** Server avatar of a waiting person: shown only when it passes the same check as the tiles; otherwise their initials. */
function Avatar({ entry }: { entry: LobbyEntry }) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = entry.avatar;
  const showImage = src !== undefined && src !== failed && isSafeImageSrc(src);
  return (
    <span className="ae-lobby__avatar" aria-hidden="true">
      {showImage ? (
        <img
          className="ae-lobby__avatar-image"
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => {
            setFailed(src);
          }}
        />
      ) : (
        initialsOf(entry.displayName)
      )}
    </span>
  );
}

/**
 * The lobby for presenter-level users, in a dialog opened by the header button: the switch (on = new participants wait for an answer),
 * the list of who is waiting with Admit and Decline for each, and Admit all / Decline all. The state shown is the server's
 * (`roomStore.lobbyEnabled`, `lobbyWaiting`): a click only sends the request, and a refusal says why. Names are text only.
 */
export function LobbyPanel() {
  const { t } = useI18n();
  const open = useStore(uiStore, (s) => s.panels.includes(PANEL_LOBBY));
  const role = useRoomStore((s) => s.role);
  const allowed = canModerate(role);
  // the panel does not wait for the user to become presenter again: it closes when the role goes
  useEffect(() => {
    if (open && !allowed) uiStore.getState().close(PANEL_LOBBY);
  }, [open, allowed]);
  if (!open || !allowed) return null;
  return (
    <Dialog
      open
      onClose={() => {
        uiStore.getState().close(PANEL_LOBBY);
      }}
      title={t('Lobby', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      size="md"
    >
      <LobbyBody />
    </Dialog>
  );
}

function LobbyBody() {
  const tools = useI18n();
  const { t } = tools;
  const enabled = useRoomStore((s) => s.lobbyEnabled);
  const entries = useRoomStore((s) => s.lobbyWaiting);
  const offset = useRoomStore((s) => s.clockOffsetMs);
  const now = useNow(1000, entries.length > 0);
  // a request sent before the panel was closed may still be pending: its button shows it until the request settles
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set(pendingKeys()));
  const [confirmRejectAll, setConfirmRejectAll] = useState(false);

  const release = useCallback((key: string): void => {
    setBusy((b) => {
      if (!b.has(key)) return b;
      const next = new Set(b);
      next.delete(key);
      return next;
    });
  }, []);
  useEffect(() => {
    const offs = pendingKeys().map((key) =>
      whenSettled(key, () => {
        release(key);
      }),
    );
    return () => {
      for (const off of offs) off();
    };
  }, [release]);

  const track = useCallback(
    (key: string, run: (done: () => void) => Promise<unknown>): Promise<unknown> => {
      setBusy((b) => new Set(b).add(key));
      return run(() => {
        release(key);
      });
    },
    [release],
  );

  const count = entries.length;
  return (
    <div className="ae-lobby">
      <div className="ae-lobby__switch">
        <Switch
          label={t('Hold new participants in the lobby', { ns: 'labels' })}
          checked={enabled}
          disabled={busy.has('set')}
          onCheckedChange={(next) => {
            void track('set', (done) => setLobby(next, tools, done));
          }}
        />
        <p className="ae-lobby__hint">
          {enabled
            ? count > 0
              ? t('Turning the lobby off lets everyone waiting in.', { ns: 'labels' })
              : t('New participants wait here until a presenter lets them in.', { ns: 'labels' })
            : t('New participants join straight away.', { ns: 'labels' })}
        </p>
      </div>

      <h3 className="ae-lobby__heading">
        {t('Waiting to join', { ns: 'labels' })} <span className="ae-lobby__count">{count}</span>
      </h3>
      {count === 0 ? (
        <p className="ae-lobby__empty" role="status">
          {t('Nobody is waiting.', { ns: 'labels' })}
        </p>
      ) : (
        <ul className="ae-lobby__list" aria-label={t('Waiting to join', { ns: 'labels' })}>
          {entries.map((entry) => (
            <li key={entry.peerId} className="ae-lobby__row">
              <Avatar entry={entry} />
              <span className="ae-lobby__who">
                <bdi className="ae-lobby__name">{entry.displayName}</bdi>
                <span className="ae-lobby__meta">
                  <span className="ae-lobby__time">{formatWait(now + offset - entry.waitingSince)}</span>
                  {entry.authenticated && <span> · {t('Signed in', { ns: 'labels' })}</span>}
                </span>
              </span>
              <span className="ae-lobby__buttons">
                <Button
                  size="sm"
                  variant="primary"
                  startIcon={<CheckIcon size={14} />}
                  loading={busy.has(`accept:${entry.peerId}`)}
                  aria-label={t('Let in {{name}}', { ns: 'buttons', vars: { name: entry.displayName } })}
                  onClick={() => {
                    void track(`accept:${entry.peerId}`, (done) => admit(entry.peerId, entry.displayName, tools, done));
                  }}
                >
                  {t('Let in', { ns: 'buttons' })}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  startIcon={<XIcon size={14} />}
                  loading={busy.has(`reject:${entry.peerId}`)}
                  aria-label={t('Decline {{name}}', { ns: 'buttons', vars: { name: entry.displayName } })}
                  onClick={() => {
                    void track(`reject:${entry.peerId}`, (done) => decline(entry.peerId, entry.displayName, tools, done));
                  }}
                >
                  {t('Decline', { ns: 'buttons' })}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="ae-lobby__footer">
        <Button
          variant="primary"
          disabled={count === 0}
          loading={busy.has('acceptAll')}
          onClick={() => {
            void track('acceptAll', (done) => admitAll(tools, done));
          }}
        >
          {t('Let everyone in', { ns: 'buttons' })}
        </Button>
        <Button
          variant="danger"
          disabled={count === 0}
          loading={busy.has('rejectAll')}
          onClick={() => {
            setConfirmRejectAll(true);
          }}
        >
          {t('Decline everyone…', { ns: 'buttons' })}
        </Button>
      </div>
      {confirmRejectAll && (
        <ConfirmDialog
          title={t('Decline everyone waiting?', { ns: 'dialogs' })}
          description={t('Everyone in the lobby is told that the host did not let them in.', { ns: 'dialogs' })}
          confirmLabel={t('Decline everyone', { ns: 'buttons' })}
          onConfirm={() => track('rejectAll', (done) => declineAll(tools, done))}
          onClose={() => {
            setConfirmRejectAll(false);
          }}
        />
      )}
    </div>
  );
}

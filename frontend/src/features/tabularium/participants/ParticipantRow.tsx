import { memo, useRef, useState, type SyntheticEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from 'zustand';

import { useI18n } from '../../../i18n/react';
import { DisplayNameMaxLen, type PeerClient, type Role } from '../../../core/signaling/protocol.gen';
import { peersStore, type PeerView } from '../../../store/peersStore';
import { Button } from '../../../ui/Button';
import { HandIcon, MicIcon, MicOffIcon, PencilIcon, ScreenShareIcon, ShieldCheckIcon, VideoIcon, VideoOffIcon } from '../../../ui/icons';

/** Outcome of `onRename`: success, or the stable error code of the failed `peer.rename` (`room.name_taken`, `peer.name_locked`, ...). */
export type RenameResult = { ok: true } | { ok: false; code: string };

/** What the row slot receives; enough to build a per-peer action menu (P4-T17) without reading the store again. */
export interface ParticipantRowContext {
  peerId: string;
  isSelf: boolean;
  name: string;
  role: Role;
}

export interface ParticipantRowProps {
  peerId: string;
  isSelf: boolean;
  /** OS/browser of the peer when the room exposes it (`PeerClient`); the stores do not keep it, the caller supplies it. */
  client?: PeerClient | undefined;
  /** Slot at the end of the row for per-peer actions. Keep its identity stable (rows are memoised). */
  renderActions?: ((context: ParticipantRowContext) => ReactNode) | undefined;
  /** Present on the self row only when renaming is allowed (not `nameLocked`). */
  onRename?: ((displayName: string) => Promise<RenameResult>) | undefined;
}

/**
 * Flat primitive projection of a `PeerView`. It deliberately omits `volumeLevel` (changes ~10 times per second per speaker),
 * `localVolume`, streams and rtt/bitrate: a row re-renders only when something it displays changes (`useShallow` compares the
 * fields one by one).
 */
function project(p: PeerView | null | undefined) {
  if (!p) return null;
  return {
    name: p.name,
    role: p.role,
    verified: p.nameVerified,
    hasAudio: p.status.hasAudio,
    hasVideo: p.status.hasVideo,
    audio: p.status.audio,
    video: p.status.video,
    screen: p.status.screen,
    hand: p.status.hand,
    path: p.connection.path,
    reconnecting: p.connection.signaling === 'reconnecting',
  };
}

const codePointLength = (s: string): number => Array.from(s).length;

/** One participant. Name and role are rendered as text (never HTML); state is conveyed by icon shape and text, not by colour alone. */
export const ParticipantRow = memo(function ParticipantRow({ peerId, isSelf, client, renderActions, onRename }: ParticipantRowProps) {
  const { t } = useI18n();
  const view = useStore(
    peersStore,
    useShallow((s) => project(isSelf ? s.self : s.peers.get(peerId))),
  );
  if (view === null) return null;

  const roleLabel = view.role === 'host' ? t('Host', { ns: 'labels' }) : view.role === 'presenter' ? t('Presenter', { ns: 'labels' }) : t('Guest', { ns: 'labels' });
  const mic = !view.hasAudio ? t('No microphone', { ns: 'labels' }) : view.audio ? t('Microphone on', { ns: 'labels' }) : t('Microphone muted', { ns: 'labels' });
  const cam = !view.hasVideo ? t('No camera', { ns: 'labels' }) : view.video ? t('Camera on', { ns: 'labels' }) : t('Camera off', { ns: 'labels' });
  const clientText = [client?.browser, client?.os].filter((x): x is string => typeof x === 'string' && x !== '').join(' · ');

  return (
    <li className="ae-participant" data-self={isSelf ? '' : undefined} aria-label={isSelf ? t('{{name}} (you)', { ns: 'labels', vars: { name: view.name } }) : view.name}>
      <div className="ae-participant__main">
        <div className="ae-participant__line">
          <span className="ae-participant__name">{view.name}</span>
          {view.verified && (
            <span role="img" aria-label={t('Verified name', { ns: 'labels' })} className="ae-participant__verified">
              <ShieldCheckIcon />
            </span>
          )}
          {isSelf && <span className="ae-participant__you">{t('You', { ns: 'labels' })}</span>}
          <span className="ae-participant__role" data-role={view.role}>
            {roleLabel}
          </span>
        </div>
        {clientText !== '' && <div className="ae-participant__client">{clientText}</div>}
        {isSelf && onRename !== undefined && <RenameSelf currentName={view.name} onRename={onRename} />}
      </div>
      <div className="ae-participant__state">
        {view.reconnecting && <span className="ae-participant__note">{t('Reconnecting', { ns: 'labels' })}</span>}
        {view.hand && (
          <span role="img" aria-label={t('Hand raised', { ns: 'labels' })} className="ae-participant__icon" data-tone="active">
            <HandIcon />
          </span>
        )}
        {view.screen && (
          <span role="img" aria-label={t('Sharing screen', { ns: 'labels' })} className="ae-participant__icon" data-tone="active">
            <ScreenShareIcon />
          </span>
        )}
        <span role="img" aria-label={mic} className="ae-participant__icon" data-tone={view.hasAudio && !view.audio ? 'danger' : undefined}>
          {view.audio && view.hasAudio ? <MicIcon /> : <MicOffIcon />}
        </span>
        <span role="img" aria-label={cam} className="ae-participant__icon" data-tone={view.hasVideo && !view.video ? 'danger' : undefined}>
          {view.video && view.hasVideo ? <VideoIcon /> : <VideoOffIcon />}
        </span>
        {!isSelf && <PathBadge path={view.path} />}
      </div>
      {renderActions !== undefined && <div className="ae-participant__actions">{renderActions({ peerId, isSelf, name: view.name, role: view.role })}</div>}
    </li>
  );
});

/** Verde Ossidiana = direct P2P, Ocra = TURN relay; the text carries the meaning as well (mono). */
function PathBadge({ path }: { path: 'direct' | 'relayed' | 'unknown' }) {
  const { t } = useI18n();
  if (path === 'unknown') return null;
  const direct = path === 'direct';
  return (
    <span
      role="img"
      aria-label={direct ? t('Direct peer-to-peer connection', { ns: 'labels' }) : t('Relayed through TURN server', { ns: 'labels' })}
      className="ae-participant__path"
      data-path={path}
    >
      <span aria-hidden="true">{direct ? 'P2P' : 'TURN'}</span>
    </span>
  );
}

function RenameSelf({ currentName, onRename }: { currentName: string; onRename: (displayName: string) => Promise<RenameResult> }) {
  const { t, translateError } = useI18n();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(currentName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);

  const stop = () => {
    setEditing(false);
    setError(null);
    // The input is about to unmount: hand focus back to the control that opened it.
    queueMicrotask(() => editButton.current?.focus());
  };

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (busy) return;
    const name = value.trim();
    const length = codePointLength(name);
    if (length < 1 || length > DisplayNameMaxLen) {
      setError(t('Enter a name of 1 to {{max}} characters.', { ns: 'labels', vars: { max: DisplayNameMaxLen } }));
      return;
    }
    if (name === currentName) {
      stop();
      return;
    }
    setBusy(true);
    let result: RenameResult;
    try {
      result = await onRename(name);
    } catch {
      result = { ok: false, code: 'internal' };
    }
    setBusy(false);
    if (result.ok) stop();
    else setError(translateError(result.code));
  };

  if (!editing) {
    return (
      <Button
        ref={editButton}
        variant="ghost"
        size="sm"
        startIcon={<PencilIcon />}
        onClick={() => {
          setValue(currentName);
          setEditing(true);
        }}
      >
        {t('Rename me', { ns: 'buttons' })}
      </Button>
    );
  }
  return (
    <form
      className="ae-participant__rename"
      onSubmit={(e) => {
        void submit(e);
      }}
      onKeyDown={(e: KeyboardEvent<HTMLFormElement>) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          stop();
        }
      }}
    >
      <label className="ae-visually-hidden" htmlFor="ae-rename-self">
        {t('Your display name', { ns: 'labels' })}
      </label>
      <input
        id="ae-rename-self"
        className="ae-tabularium__input"
        value={value}
        autoFocus
        aria-invalid={error !== null}
        aria-describedby={error !== null ? 'ae-rename-self-error' : undefined}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
        }}
      />
      <Button type="submit" size="sm" variant="primary" disabled={busy}>
        {t('Save', { ns: 'buttons' })}
      </Button>
      <Button size="sm" variant="ghost" onClick={stop}>
        {t('Cancel', { ns: 'buttons' })}
      </Button>
      {error !== null && (
        <p id="ae-rename-self-error" role="alert" className="ae-participant__error">
          {error}
        </p>
      )}
    </form>
  );
}

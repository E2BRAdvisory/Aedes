import { useEffect, useRef, useState, type SyntheticEvent } from 'react';

import type { JoinParams } from '../../app/joinParams';
import { sanitizeName } from '../../app/joinParams';
import {
  getPrejoinJoin,
  getPrejoinMedia,
  redirectToLogin as defaultRedirectToLogin,
  type PrejoinJoin,
  type PrejoinJoinOutcome,
  type PrejoinMedia,
} from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { useRoomStore, type RejoinRefusal } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { MicIcon, MicOffIcon, VideoIcon, VideoOffIcon } from '../../ui/icons';
import { announce } from '../../ui/announcer';
import { Avatar } from './Avatar';
import { AvatarPicker, INITIALS_CHOICE, type AvatarChoice } from './AvatarPicker';
import type { AvatarCanvasDeps } from './avatarImage';
import { DeviceSelect } from './DeviceSelect';
import { MediaErrors, type MediaIssue, type MediaIssueSource } from './MediaErrors';
import { NameField } from './NameField';
import { PasswordDialog, type PasswordDialogMode } from './PasswordDialog';
import { Preview } from './Preview';
import { randomName } from './randomName';
import './Prejoin.css';

export interface PrejoinProps {
  /** Validated join parameters (`/join` URL). `audio`/`video` set the initial toggles, `name`/`avatar` pre-fill the form. */
  params: JoinParams;
  /** The join was accepted (`room.joined` or `lobby.waiting`) or, without a wired join, the user pressed Join. */
  onJoin: (request: JoinParams) => void;
  /** Local media commands. Default: `getPrejoinMedia()` from `app/services`. */
  media?: PrejoinMedia;
  /** The `room.join` round trip. Default: `getPrejoinJoin()`. */
  join?: PrejoinJoin;
  /** `user_auth`: go to the login. Default: `redirectToLogin` of `app/services` (same-origin only). */
  redirectToLogin?: (loginUrl: string, roomId: string) => boolean;
  /** Test seam for the upload pipeline. */
  avatarCanvasDeps?: AvatarCanvasDeps;
  /**
   * Why the user is back here after being in the room: a "Use here" whose join was refused (`name_taken`: another session of the
   * room holds the name; `error`: the request failed). Shown as the usual name / form error, with the name field focused.
   */
  refusal?: RejoinRefusal;
}

type Dialog = { mode: PasswordDialogMode; retryAfterMs?: number } | null;

function initialAvatar(avatar: string | undefined): AvatarChoice {
  if (avatar === undefined) return INITIALS_CHOICE;
  return { kind: avatar.startsWith('data:') ? 'upload' : 'url', src: avatar };
}

/**
 * Prejoin: device selection with a live preview, name (random, locked by the identity), profile picture, and the join
 * with its outcomes (password dialog, name already taken, login required, refused avatar). Joining with the camera and
 * microphone off is always possible: a failed device only produces an explanation and a retry.
 */
export function Prejoin({ params, onJoin, media, join, redirectToLogin, avatarCanvasDeps, refusal }: PrejoinProps) {
  const { t, translateError } = useI18n();
  const mediaApi = media ?? getPrejoinMedia();
  const joinApi = join ?? getPrejoinJoin();
  const toLogin = redirectToLogin ?? defaultRedirectToLogin;

  const identity = useRoomStore((s) => s.serverInfo?.identity ?? null);
  const nameLocked = identity?.nameLocked === true && (identity.displayName ?? '') !== '';
  const devices = useMediaStore((s) => s.devices);
  const selected = useMediaStore((s) => s.selected);
  const camLocal = useMediaStore((s) => s.local.cam);
  const micLocal = useMediaStore((s) => s.local.mic);
  const permissions = useMediaStore((s) => s.permissions);

  const [typedName, setTypedName] = useState(() => params.name ?? settingsStore.getState().displayName);
  const name = nameLocked ? (identity.displayName ?? '') : typedName;
  const [nameError, setNameError] = useState<string | null>(() => (refusal === 'name_taken' ? t('That name is already used in this room. Choose another.') : null));
  const [avatar, setAvatar] = useState<AvatarChoice>(() => initialAvatar(params.avatar));
  const [micWanted, setMicWanted] = useState(params.audio ?? true);
  const [camWanted, setCamWanted] = useState(params.video ?? true);
  const [issues, setIssues] = useState<MediaIssue[]>([]);
  const [retrying, setRetrying] = useState<ReadonlySet<MediaIssueSource>>(new Set());
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(() => (refusal === 'error' ? t('Could not join the room. Try again.') : null));

  const nameInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const joined = useRef(false);
  const inFlight = useRef<AbortController | null>(null);

  // Device notices -> issues (the latest per device). Devices are listed once; the preview starts for the wanted ones.
  useEffect(() => {
    const unsubscribe = mediaApi.onNotice((notice) => {
      if (notice.source !== 'audio' && notice.source !== 'video') return;
      const issue: MediaIssue = { source: notice.source, code: notice.code, message: notice.message, level: notice.level };
      setIssues((current) => [...current.filter((i) => i.source !== issue.source), issue]);
    });
    return unsubscribe;
  }, [mediaApi]);

  // back from a refused "Use here": the name is what to fix
  useEffect(() => {
    // `Page` leaves the focus alone when a child already has it (child effects run first): no timing involved
    if (refusal === 'name_taken') nameInput.current?.focus();
  }, [refusal]);

  const initialWants = useRef({ mic: micWanted, cam: camWanted });
  useEffect(() => {
    mounted.current = true;
    const wants = initialWants.current;
    void mediaApi.refreshDevices();
    if (wants.mic) void mediaApi.startMic();
    if (wants.cam) void mediaApi.startCam();
    return () => {
      mounted.current = false;
      inFlight.current?.abort();
      // Leaving without joining (back, route change): do not keep the camera lit. After a join the room owns the tracks.
      if (!joined.current) mediaApi.releasePreview();
    };
  }, [mediaApi]);

  const toggle = (source: MediaIssueSource) => {
    const micSide = source === 'audio';
    const wanted = micSide ? micWanted : camWanted;
    const hasStream = (micSide ? micLocal : camLocal).stream !== null;
    const next = !wanted;
    (micSide ? setMicWanted : setCamWanted)(next);
    if (next && !hasStream) {
      void (micSide ? mediaApi.startMic() : mediaApi.startCam());
    } else if (micSide) {
      mediaApi.setMicEnabled(next);
    } else {
      mediaApi.setCamEnabled(next);
    }
  };

  const retry = (source: MediaIssueSource) => {
    setIssues((current) => current.filter((i) => i.source !== source));
    setRetrying((current) => new Set(current).add(source));
    (source === 'audio' ? setMicWanted : setCamWanted)(true);
    const done = () => {
      if (!mounted.current) return;
      setRetrying((current) => {
        const next = new Set(current);
        next.delete(source);
        return next;
      });
    };
    (source === 'audio' ? mediaApi.startMic() : mediaApi.startCam()).then(done, done);
  };

  // A denied permission with no notice (the notice may have come before this page mounted) is still explained.
  const shown: MediaIssue[] = [...issues];
  for (const [source, state, stream] of [
    ['audio', permissions.audio, micLocal.stream],
    ['video', permissions.video, camLocal.stream],
  ] as const) {
    if (state === 'denied' && stream === null && !retrying.has(source) && !shown.some((i) => i.source === source)) {
      shown.push({ source, code: 'media.denied', message: 'Permission denied.', level: 'error' });
    }
  }

  const handleDenied = (outcome: Extract<PrejoinJoinOutcome, { kind: 'denied' }>): void => {
    if (outcome.reason === 'locked') {
      setFormError(null);
      if (outcome.detail === 'password_blocked') {
        setDialog(outcome.retryAfterMs === undefined ? { mode: 'blocked' } : { mode: 'blocked', retryAfterMs: outcome.retryAfterMs });
      } else {
        setDialog({ mode: outcome.detail === 'password_invalid' ? 'invalid' : 'required' });
      }
      return;
    }
    setDialog(null);
    if (outcome.reason === 'unauthorized') {
      if (outcome.loginUrl !== undefined && toLogin(outcome.loginUrl, params.roomId)) return;
      setFormError(t('You need to sign in to join this room.'));
      return;
    }
    setFormError(deniedText(outcome.reason, t));
  };

  // The profile name is remembered for the next visit; a verified name or one supplied by the link is not the user's choice.
  const remember = (clean: string): void => {
    if (!nameLocked && clean !== params.name) settingsStore.getState().set('displayName', clean);
  };

  const run = async (password: string | undefined): Promise<void> => {
      if (joined.current || inFlight.current !== null) return;
      const clean = sanitizeName(name);
      if (clean === undefined) {
        setNameError(t('Enter the name others will see.'));
        nameInput.current?.focus();
        return;
      }
      setNameError(null);
      setFormError(null);
      const buildRequest = (withAvatar: boolean): JoinParams => {
        const rest: JoinParams = { ...params };
        delete rest.avatar;
        return {
          ...rest,
          name: clean,
          audio: micWanted && micLocal.stream !== null,
          video: camWanted && camLocal.stream !== null,
          ...(withAvatar && avatar.kind !== 'initials' ? { avatar: avatar.src } : {}),
        };
      };
      if (joinApi === null) {
        // No join is wired: hand over and let the room session perform it (no password / name_taken handling then).
        joined.current = true;
        remember(clean);
        onJoin(buildRequest(true));
        return;
      }
      setBusy(true);
      const controller = new AbortController();
      inFlight.current = controller;
      const send = async (withAvatar: boolean, secret: string | undefined): Promise<PrejoinJoinOutcome> => {
        const request = buildRequest(withAvatar);
        try {
          const outcome = await joinApi.submit(request, secret, controller.signal);
          if (outcome.kind === 'avatar_rejected' && withAvatar) {
            // The server refused the picture: fall back to initials and try again without it.
            if (mounted.current) {
              setAvatar(INITIALS_CHOICE);
              announce(t('The picture was not accepted. Initials are used instead.'));
            }
            return await send(false, secret);
          }
          if (outcome.kind === 'accepted' && !controller.signal.aborted) {
            joined.current = true;
            remember(clean);
            onJoin(request);
          }
          return outcome;
        } catch {
          return { kind: 'error', code: 'unknown' };
        }
      };
      const outcome = await send(true, password);
      if (inFlight.current === controller) inFlight.current = null;
      if (!mounted.current || controller.signal.aborted) return;
      setBusy(false);
      switch (outcome.kind) {
        case 'accepted':
          setDialog(null);
          return;
        case 'name_taken':
          setDialog(null);
          setNameError(t('That name is already used in this room. Choose another.'));
          nameInput.current?.focus();
          return;
        case 'avatar_rejected':
        case 'error':
          setDialog(null);
          setFormError(translateError(outcome.kind === 'error' ? outcome.code : 'unknown', t('Could not join the room. Try again.')));
          return;
        case 'denied':
          handleDenied(outcome);
          return;
      }
  };

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    void run(undefined);
  };

  const camOn = camWanted && camLocal.enabled && camLocal.stream !== null;
  const micOn = micWanted && micLocal.enabled && micLocal.stream !== null;
  const displayed = name === '' ? t('Guest') : name;

  return (
    <div className="pj">
      <div className="pj__preview">
        <Preview
          stream={camOn ? camLocal.stream : null}
          label={t('Camera preview')}
          fallback={<Avatar name={displayed} src={avatar.kind === 'initials' ? null : avatar.src} size="lg" />}
        />
        <div className="pj__toggles">
          <IconButton
            label={micWanted ? t('Turn microphone off', { ns: 'tooltips' }) : t('Turn microphone on', { ns: 'tooltips' })}
            icon={micWanted ? <MicIcon /> : <MicOffIcon />}
            variant="secondary"
            tone={micWanted ? 'neutral' : 'danger'}
            onClick={() => {
              toggle('audio');
            }}
          />
          <IconButton
            label={camWanted ? t('Turn camera off', { ns: 'tooltips' }) : t('Turn camera on', { ns: 'tooltips' })}
            icon={camWanted ? <VideoIcon /> : <VideoOffIcon />}
            variant="secondary"
            tone={camWanted ? 'neutral' : 'danger'}
            onClick={() => {
              toggle('video');
            }}
          />
        </div>
        <p className="pj__state" aria-live="polite">
          {micOn ? t('Microphone on') : t('Microphone off')}
          {' · '}
          {camOn ? t('Camera on') : t('Camera off')}
        </p>
      </div>

      <form className="pj__form" onSubmit={submit} noValidate>
        <p className="pj__slug">
          <span className="pj-mono" aria-label={t('Room name')}>
            {params.roomId}
          </span>
        </p>
        <NameField
          value={name}
          onChange={(value) => {
            setTypedName(value);
            setNameError(null);
          }}
          locked={nameLocked}
          error={nameError}
          inputRef={nameInput}
          onRandom={() => {
            setTypedName(randomName());
            setNameError(null);
          }}
        />
        <AvatarPicker
          name={displayed}
          choice={avatar}
          onChange={setAvatar}
          {...(avatarCanvasDeps === undefined ? {} : { canvasDeps: avatarCanvasDeps })}
        />
        <DeviceSelect
          label={t('Microphone')}
          devices={devices.audioinput}
          value={selected.mic}
          onChange={(id) => {
            void mediaApi.selectDevice('mic', id);
          }}
        />
        <DeviceSelect
          label={t('Camera')}
          devices={devices.videoinput}
          value={selected.cam}
          onChange={(id) => {
            void mediaApi.selectDevice('cam', id);
          }}
        />
        {devices.audiooutput.length > 0 && (
          <DeviceSelect
            label={t('Speaker')}
            devices={devices.audiooutput}
            value={selected.speaker}
            onChange={(id) => {
              void mediaApi.selectDevice('speaker', id);
            }}
          />
        )}
        <MediaErrors issues={shown} onRetry={retry} />
        {formError !== null && (
          <p className="pj-field__error" role="alert">
            {formError}
          </p>
        )}
        <div className="pj__actions">
          <Button type="submit" variant="primary" loading={busy && dialog === null}>
            {t('Join room', { ns: 'buttons' })}
          </Button>
        </div>
      </form>

      <PasswordDialog
        open={dialog !== null}
        mode={dialog?.mode ?? 'required'}
        {...(dialog?.retryAfterMs === undefined ? {} : { retryAfterMs: dialog.retryAfterMs })}
        busy={busy && dialog !== null}
        onSubmit={(password) => {
          void run(password);
        }}
        onCancel={() => {
          setDialog(null);
        }}
        onUnblocked={() => {
          setDialog({ mode: 'required' });
        }}
      />
    </div>
  );
}

function deniedText(reason: string, t: (key: string) => string): string {
  switch (reason) {
    case 'banned':
      return t('You cannot join this room.');
    case 'full':
      return t('This room is full.');
    case 'join_locked':
      return t('This room is closed to new participants.');
    case 'time_limit_reached':
      return t('The time limit of this room has been reached.');
    case 'not_allowed':
      return t('Your account is not allowed in this room.');
    case 'invalid_room':
      return t('This room name is not valid.');
    default:
      return t('Could not join the room. Try again.');
  }
}

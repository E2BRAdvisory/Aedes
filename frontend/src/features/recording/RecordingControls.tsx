import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import { getRecording, type RecordingSource } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { RecordIcon } from '../../ui/icons';
import './recording.css';

/**
 * Instrumenta: start, pause, resume and stop of the local recording. Where it is mounted (a dock menu, a settings tab, a
 * dialog) is the host's choice; it renders nothing when the browser cannot record or the room has recording turned off.
 *
 *  - idle, desktop: "Record screen" and "Record camera"; mobile: one "Start recording" (the camera; the engine forces it);
 *  - the camera options are disabled, with the reason written, while the camera is off;
 *  - recording / paused: "Pause recording" (or "Resume recording") and "Stop recording"; saving: one busy button;
 *  - the two buttons keep their place in the DOM across the states, so keyboard focus stays on the same control;
 *  - there is no `aria-pressed`: the name of the action changes instead.
 *
 * Every click starts the engine synchronously (the screen and save pickers need the user activation). Failures are not
 * shown here: the engine reports them as `media.notice` and the toast viewport speaks them.
 */
export function RecordingControls() {
  const { t } = useI18n();
  const api = getRecording();
  const state = useMediaStore((s) => s.recording.state);
  const camOn = useMediaStore((s) => s.local.cam.stream !== null);
  const allowed = useRoomStore((s) => s.serverInfo?.features.recording === true);
  const snapshot = useSyncExternalStore(api.subscribe, api.getSnapshot);
  const [starting, setStarting] = useState(false);
  const alive = useRef(true);
  const hintId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const support = api.support();
  if (!support.available || !allowed) return null;

  const begin = (source: RecordingSource): void => {
    if (starting) return;
    setStarting(true);
    void api.start(source).finally(() => {
      if (alive.current) setStarting(false);
    });
  };
  const idle = state === 'idle';
  const saving = state === 'stopping';
  const cameraHint = !camOn && (idle || !support.screen);
  const startLabel = t('Start recording', { ns: 'buttons' });

  let primary: { label: string; onClick: () => void; disabled: boolean };
  let secondary: { label: string; onClick: () => void; disabled: boolean } | null;
  if (idle) {
    if (support.screen) {
      primary = { label: t('Record screen', { ns: 'buttons' }), onClick: () => { begin('screen'); }, disabled: false };
      secondary = { label: t('Record camera', { ns: 'buttons' }), onClick: () => { begin('camera'); }, disabled: !camOn };
    } else {
      primary = { label: startLabel, onClick: () => { begin('camera'); }, disabled: !camOn };
      secondary = null;
    }
  } else {
    primary = state === 'paused'
      ? { label: t('Resume recording', { ns: 'buttons' }), onClick: () => { api.resume(); }, disabled: false }
      : { label: t('Pause recording', { ns: 'buttons' }), onClick: () => { api.pause(); }, disabled: saving };
    secondary = { label: t('Stop recording', { ns: 'buttons' }), onClick: () => { void api.stop(); }, disabled: saving };
  }

  const where = snapshot.mode === 'disk' ? t('The file is saved on this device while you record.', { ns: 'labels' }) : snapshot.mode === 'download' ? t('The file downloads when you stop.', { ns: 'labels' }) : null;
  return (
    <div className="ae-recctl" role="group" aria-label={t('Recording', { ns: 'labels' })}>
      <div className="ae-recctl__buttons">
        <Button
          key="primary"
          variant={idle ? 'primary' : 'secondary'}
          startIcon={idle ? <RecordIcon size={16} /> : undefined}
          loading={starting && idle}
          disabled={primary.disabled}
          aria-describedby={cameraHint && primary.disabled ? hintId : undefined}
          onClick={primary.onClick}
        >
          {primary.label}
        </Button>
        {secondary === null ? null : (
          <Button
            key="secondary"
            variant="secondary"
            loading={saving}
            disabled={secondary.disabled && !saving}
            aria-describedby={cameraHint && secondary.disabled ? hintId : undefined}
            onClick={secondary.onClick}
          >
            {saving ? t('Saving the recording', { ns: 'labels' }) : secondary.label}
          </Button>
        )}
      </div>
      {cameraHint ? (
        <p id={hintId} className="ae-recctl__hint">
          {t('Turn on your camera to record it.', { ns: 'labels' })}
        </p>
      ) : null}
      {idle ? (
        <p className="ae-recctl__hint">{t('Everyone in the room is told when you record.', { ns: 'labels' })}</p>
      ) : where === null ? null : (
        <p className="ae-recctl__hint">{where}</p>
      )}
    </div>
  );
}

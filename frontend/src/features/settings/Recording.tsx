import { getRecording } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { RecordingControls } from '../recording';
import { SettingsSection } from './fields';

/**
 * Settings tab "Recording": the controls of the local recording (the same ones as the dock's Recording panel). When the room or the
 * browser cannot record, the tab says so instead of staying empty. The recording is made and kept on this device.
 */
export function RecordingSettings() {
  const { t } = useI18n();
  const allowed = useRoomStore((s) => s.serverInfo?.features.recording === true);
  const available = getRecording().support().available;
  return (
    <div className="st-panel">
      <SettingsSection id="recording" title={t('Recording', { ns: 'labels' })} hint={t('The recording is made and saved on this device only.', { ns: 'labels' })}>
        {allowed && available ? (
          <RecordingControls />
        ) : (
          <p className="st-status" role="status">
            {allowed ? t('This browser cannot record.', { ns: 'labels' }) : t('Recording is turned off in this room.', { ns: 'labels' })}
          </p>
        )}
      </SettingsSection>
    </div>
  );
}

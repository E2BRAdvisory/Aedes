import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';

import { getMicLevel, services, setNoiseSuppression, subscribeMicLevel, type DeviceKind } from '../../app/services';
import type { DeviceInfo } from '../../core/events/EventBus';
import { useI18n } from '../../i18n/react';
import { mediaStore, useMediaStore } from '../../store/mediaStore';
import { settingsStore, useSettingsStore } from '../../store/settingsStore';
import { Button, Select, Slider, Switch } from '../../ui';
import { soundUrl } from '../../ui/sounds';
import { SettingsRow, SettingsSection } from './fields';

/** The browser has no `setSinkId` on every platform: the element is asked, never assumed. */
interface SinkCapable {
  setSinkId?: (id: string) => Promise<void>;
}

type TestState = 'idle' | 'playing' | 'failed';

/** Plays one short sound on the selected speaker at the master volume of the room. Resolves false when the browser refuses. */
async function playOnSpeaker(audio: HTMLAudioElement & SinkCapable, speaker: string | null, volume: number): Promise<boolean> {
  audio.volume = Math.min(1, Math.max(0, volume));
  if (typeof audio.setSinkId === 'function') {
    try {
      await audio.setSinkId(speaker ?? '');
    } catch {
      // the device went away or is refused: the default output plays, which is what the test then says
    }
  }
  try {
    audio.currentTime = 0;
    await audio.play();
    return true;
  } catch {
    return false;
  }
}

function DevicePicker({ kind, devices, selected }: { kind: DeviceKind; devices: readonly DeviceInfo[]; selected: string | null }) {
  const { t } = useI18n();
  const title = kind === 'mic' ? t('Microphone', { ns: 'labels' }) : t('Speaker', { ns: 'labels' });
  const fallback = (n: number): string => (kind === 'mic' ? t('Microphone {{n}}', { ns: 'labels', vars: { n } }) : t('Speaker {{n}}', { ns: 'labels', vars: { n } }));
  // an id that is no longer listed (the device was unplugged) shows as the default instead of an empty select
  const known = selected !== null && devices.some((d) => d.deviceId === selected);
  const options = [
    { value: '', label: t('System default', { ns: 'labels' }) },
    ...devices.map((d, i) => ({ value: d.deviceId, label: d.label === '' ? fallback(i + 1) : d.label })),
  ];
  return (
    <SettingsRow label={title}>
      <Select
        label={title}
        value={known ? selected : ''}
        options={options}
        onValueChange={(value) => {
          // failures are reported by the engine as `media.notice`; the selection shown comes from the store
          void Promise.resolve()
            .then(() => services.media.selectDevice(kind, value === '' ? null : value))
            .catch(() => undefined);
        }}
      />
    </SettingsRow>
  );
}

/** The bar that follows the level of the own microphone (10 Hz). It reads the level, never the stream. */
function PitchBar() {
  const { t } = useI18n();
  const level = useSyncExternalStore(subscribeMicLevel, getMicLevel, getMicLevel);
  const live = useMediaStore((s) => s.local.mic.stream !== null && s.local.mic.enabled);
  const shown = live ? level : 0;
  return (
    <div className="st-field">
      <div
        role="meter"
        aria-label={t('Microphone level', { ns: 'labels' })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(shown * 100)}
        className="st-meter"
        style={{ '--st-level': shown } as CSSProperties}
      >
        <div className="st-meter__fill" />
      </div>
      <span className="st-hint">{live ? t('Speak to see the bar move.', { ns: 'labels' }) : t('Turn the microphone on to see its level.', { ns: 'labels' })}</span>
    </div>
  );
}

/**
 * Settings tab "Audio": noise suppression (RNNoise), push-to-talk, the microphone and the speaker, the master volume of everything
 * the room plays, a speaker test and the level bar of the microphone.
 */
export function AudioSettings() {
  const { t } = useI18n();
  const noise = useMediaStore((s) => s.effects.noise);
  const mics = useMediaStore((s) => s.devices.audioinput);
  const speakers = useMediaStore((s) => s.devices.audiooutput);
  const selectedMic = useMediaStore((s) => s.selected.mic);
  const selectedSpeaker = useMediaStore((s) => s.selected.speaker);
  const ptt = useSettingsStore((s) => s.pushToTalk);
  const volume = useSettingsStore((s) => s.outputVolume);
  const canPickSpeaker = services.media.support().speaker;

  const [test, setTest] = useState<TestState>('idle');
  const audio = useRef<(HTMLAudioElement & SinkCapable) | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      audio.current?.pause();
      audio.current = null;
    };
  }, []);

  const runTest = (): void => {
    audio.current?.pause();
    const el = new Audio(soundUrl('blip')) as HTMLAudioElement & SinkCapable;
    audio.current = el;
    setTest('playing');
    el.onended = () => {
      if (alive.current && audio.current === el) setTest('idle');
    };
    void playOnSpeaker(el, mediaStore.getState().selected.speaker, settingsStore.getState().outputVolume).then((ok) => {
      if (alive.current && audio.current === el && !ok) setTest('failed');
    });
  };

  return (
    <div className="st-panel">
      <SettingsSection id="audio-input" title={t('Microphone', { ns: 'labels' })}>
        <SettingsRow label={t('Noise suppression', { ns: 'labels' })} hint={t('Removes steady background noise from your microphone before it is sent.', { ns: 'labels' })}>
          <Switch
            aria-label={t('Noise suppression', { ns: 'labels' })}
            checked={noise !== 'off'}
            onCheckedChange={(on) => {
              settingsStore.getState().set('noiseSuppression', on ? 'rnnoise' : 'off');
              void setNoiseSuppression(on);
            }}
          />
        </SettingsRow>
        <SettingsRow label={t('Push to talk', { ns: 'labels' })} hint={t('Hold the space bar to speak; the microphone is muted otherwise.', { ns: 'labels' })}>
          <Switch
            aria-label={t('Push to talk', { ns: 'labels' })}
            checked={ptt}
            onCheckedChange={(on) => {
              settingsStore.getState().set('pushToTalk', on);
            }}
          />
        </SettingsRow>
        {mics.length > 0 && <DevicePicker kind="mic" devices={mics} selected={selectedMic} />}
        <PitchBar />
      </SettingsSection>
      <SettingsSection id="audio-output" title={t('Speaker', { ns: 'labels' })}>
        {canPickSpeaker && speakers.length > 0 && <DevicePicker kind="speaker" devices={speakers} selected={selectedSpeaker} />}
        <SettingsRow label={t('Master volume', { ns: 'labels' })} hint={t('Applies to everyone you hear. Each person also has a volume of their own.', { ns: 'labels' })}>
          <Slider
            label={t('Master volume', { ns: 'labels' })}
            value={Math.round(volume * 100)}
            min={0}
            max={100}
            step={5}
            valueText={(v) => t('{{n}} percent', { ns: 'labels', vars: { n: v } })}
            onValueChange={(v) => {
              settingsStore.getState().set('outputVolume', v / 100);
            }}
          />
        </SettingsRow>
        <SettingsRow label={t('Speaker test', { ns: 'labels' })}>
          <Button size="sm" onClick={runTest} loading={test === 'playing'}>
            {t('Play a test sound', { ns: 'buttons' })}
          </Button>
        </SettingsRow>
        <p className="st-status" role="status" data-tone={test === 'failed' ? 'error' : undefined}>
          {test === 'failed' ? t('The test sound could not be played on this speaker.', { ns: 'labels' }) : ''}
        </p>
      </SettingsSection>
    </div>
  );
}

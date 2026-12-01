import { coreVideoFps, settingsServices } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { settingsStore, useSettingsStore, type ObjectFit, type VideoQuality } from '../../store/settingsStore';
import { Select, Switch } from '../../ui';
import { SettingsRow, SettingsSection } from './fields';
import { VideoEffects } from './VideoEffects';

/** Frame rates the capture engine offers (the persisted value may be any integer 1..60; the nearest step is shown). */
const FPS_STEPS = [60, 30, 15, 5] as const;

const QUALITIES: readonly VideoQuality[] = ['qvga', 'vga', 'hd', 'fhd', 'uhd'];
const FITS: readonly ObjectFit[] = ['cover', 'contain', 'fill'];

/** Applies the quality and rate saved in the settings to the live camera. */
function applyQuality(): void {
  const s = settingsStore.getState();
  void settingsServices.setVideoQuality(s.videoQuality, s.videoFps);
}

/**
 * Settings tab "Video": camera quality and frame rate (applied to the live track at once), how a tile fits its video, the mirror
 * of the own picture, and the background effect. Quality and rate are the camera's; the screen share has its own.
 */
export function VideoSettings() {
  const { t } = useI18n();
  const quality = useSettingsStore((s) => s.videoQuality);
  const fps = useSettingsStore((s) => s.videoFps);
  const fit = useSettingsStore((s) => s.videoObjectFit);
  const mirror = useSettingsStore((s) => s.mirrorSelfVideo);

  const qualityLabel = (q: VideoQuality): string => {
    switch (q) {
      case 'qvga':
        return t('Very low (320 x 240)', { ns: 'labels' });
      case 'vga':
        return t('Low (640 x 480)', { ns: 'labels' });
      case 'hd':
        return t('HD (1280 x 720)', { ns: 'labels' });
      case 'fhd':
        return t('Full HD (1920 x 1080)', { ns: 'labels' });
      case 'uhd':
        return t('Ultra HD (3840 x 2160)', { ns: 'labels' });
    }
  };
  const fitLabel = (f: ObjectFit): string => {
    switch (f) {
      case 'cover':
        return t('Fill the tile (crop the edges)', { ns: 'labels' });
      case 'contain':
        return t('Show everything (bars may appear)', { ns: 'labels' });
      case 'fill':
        return t('Stretch to the tile', { ns: 'labels' });
    }
  };

  return (
    <div className="st-panel">
      <SettingsSection id="video-quality" title={t('Camera quality', { ns: 'labels' })} hint={t('A higher quality uses more bandwidth; every participant you are connected to receives it.', { ns: 'labels' })}>
        <SettingsRow label={t('Resolution', { ns: 'labels' })}>
          <Select
            label={t('Resolution', { ns: 'labels' })}
            value={quality}
            options={QUALITIES.map((q) => ({ value: q, label: qualityLabel(q) }))}
            onValueChange={(value) => {
              if (settingsStore.getState().set('videoQuality', value as VideoQuality)) applyQuality();
            }}
          />
        </SettingsRow>
        <SettingsRow label={t('Frame rate', { ns: 'labels' })}>
          <Select
            label={t('Frame rate', { ns: 'labels' })}
            value={String(coreVideoFps(fps))}
            options={FPS_STEPS.map((f) => ({ value: String(f), label: t('{{n}} frames per second', { ns: 'labels', vars: { n: f } }) }))}
            onValueChange={(value) => {
              if (settingsStore.getState().set('videoFps', Number(value))) applyQuality();
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection id="video-tiles" title={t('Video tiles', { ns: 'labels' })}>
        <SettingsRow label={t('Video fit', { ns: 'labels' })}>
          <Select
            label={t('Video fit', { ns: 'labels' })}
            value={fit}
            options={FITS.map((f) => ({ value: f, label: fitLabel(f) }))}
            onValueChange={(value) => {
              settingsStore.getState().set('videoObjectFit', value as ObjectFit);
            }}
          />
        </SettingsRow>
        <SettingsRow label={t('Mirror my video', { ns: 'labels' })} hint={t('Only you see it mirrored; the others see the real picture.', { ns: 'labels' })}>
          <Switch
            aria-label={t('Mirror my video', { ns: 'labels' })}
            checked={mirror}
            onCheckedChange={(on) => {
              settingsStore.getState().set('mirrorSelfVideo', on);
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection id="video-effects" title={t('Virtual background', { ns: 'labels' })}>
        <VideoEffects />
      </SettingsSection>
    </div>
  );
}

import { useRef } from 'react';

import { getEffects, type EffectsApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useAttachStream } from '../spatium/media';
import { VideoEffects } from '../settings/VideoEffects';
import './EffectPreview.css';

export interface EffectPreviewProps {
  /** The local camera stream the stores expose (it already carries the effect once it is active), or `null`. */
  stream: MediaStream | null;
  effects?: EffectsApi;
}

/**
 * Prejoin: the camera preview next to the background controls, so the user sees the effect before entering the room.
 * It reads the stream from the stores and never touches a track (the lifecycle belongs to `core/media`).
 */
export function EffectPreview({ stream, effects: given }: EffectPreviewProps) {
  const effects = given ?? getEffects();
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useAttachStream(videoRef, stream);
  return (
    <div className="fxp">
      <div className="fxp__frame">
        {stream === null ? (
          <p className="fxp__empty">{t('Turn the camera on to preview the effect.', { ns: 'labels' })}</p>
        ) : (
          <video ref={videoRef} className="fxp__video" muted playsInline autoPlay aria-label={t('Camera preview', { ns: 'labels' })} />
        )}
      </div>
      <VideoEffects effects={effects} compact />
    </div>
  );
}

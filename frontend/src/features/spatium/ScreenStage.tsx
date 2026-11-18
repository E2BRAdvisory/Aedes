import type { ReactNode } from 'react';
import { useRef } from 'react';

import { useI18n } from '../../i18n/react';
import { mobileStripEdge } from './layouts';
import { useElementSize } from './useElementSize';

export interface ScreenStageProps {
  /** The shared screen (already a `VideoTile`: pinch zoom lives in the tile). */
  stage: ReactNode;
  /** Thumbnails of everybody else, camera of the sharer included. */
  strip: ReactNode;
}

/**
 * Mobile screen stage: the shared screen takes the room, the other tiles become a scrolling thumbnail strip (under the
 * screen in portrait, beside it in landscape: it follows the measured box, so a rotation re-lays it out by itself).
 * Pure layout: no media, no state. Without `ResizeObserver` or a measured box it falls back to the strip under the screen.
 */
export function ScreenStage({ stage, strip }: ScreenStageProps) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const size = useElementSize(ref);
  const edge = size.width > 0 && size.height > 0 ? mobileStripEdge(size) : 'bottom';
  return (
    <div ref={ref} className="sp-screen-stage" data-edge={edge} data-testid="sp-screen-stage">
      <div className="sp-screen-stage__main">{stage}</div>
      <div className="sp-screen-stage__strip" role="group" aria-label={t('Participants', { ns: 'labels' })}>
        {strip}
      </div>
    </div>
  );
}

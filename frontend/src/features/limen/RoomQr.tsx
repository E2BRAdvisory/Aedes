import { useEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { drawQr, qrColors } from './qrDraw';
import { buildQrMatrix } from './qrMatrix';
import './RoomQr.css';

export interface RoomQrProps {
  /**
   * Builds the text to encode when the code is drawn (the room link, with `#clavis` only if the owner decided so). It is called at draw time and its
   * result is never stored: not in state, not in an attribute, not in the accessible name. Return `null` for "nothing to show".
   */
  getText: () => string | null;
  /** Change this (with a value that carries no secret) when the text may have changed. */
  revision?: string;
}

type Phase = 'idle' | 'ready' | 'too_long' | 'failed';

/**
 * Limen: the QR code of a room link, drawn on a canvas in this page. Nothing is sent anywhere; the code is not a picture URL, so it does not
 * reach an image proxy, a history entry or a log. The canvas has a text alternative that says what it is, never what it encodes.
 */
export function RoomQr({ getText, revision = '' }: RoomQrProps) {
  const { t } = useI18n();
  const canvas = useRef<HTMLCanvasElement>(null);
  const getTextRef = useRef(getText);
  const [phase, setPhase] = useState<Phase>('idle');
  useEffect(() => {
    getTextRef.current = getText;
  });
  useEffect(() => {
    const run = { live: true }; // a property, not a local: the cleanup flips it while the async body is suspended
    void (async () => {
      const text = getTextRef.current();
      if (text === null) {
        setPhase('idle');
        return;
      }
      try {
        const result = await buildQrMatrix(text);
        if (!run.live) return;
        if (!result.ok) {
          setPhase(result.reason === 'too_long' ? 'too_long' : 'failed');
          return;
        }
        const el = canvas.current;
        setPhase(el !== null && drawQr(el, result.matrix, qrColors(el)) ? 'ready' : 'failed');
      } catch {
        if (run.live) setPhase('failed');
      }
    })();
    return () => {
      run.live = false;
    };
  }, [revision]);
  return (
    <div className="ae-qr">
      <canvas ref={canvas} className="ae-qr__canvas" role="img" aria-label={t('QR code of the room link', { ns: 'labels' })} hidden={phase !== 'ready'} />
      {phase === 'too_long' || phase === 'failed' ? (
        <p className="ae-qr__note" role="note">
          {phase === 'too_long' ? t('The link is too long for a QR code.', { ns: 'labels' }) : t('The QR code could not be drawn.', { ns: 'labels' })}
        </p>
      ) : null}
    </div>
  );
}

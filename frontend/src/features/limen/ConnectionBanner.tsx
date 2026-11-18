import { useEffect, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { XIcon } from '../../ui/icons';

type BannerKind = 'reconnecting' | 'shutdown';

/**
 * Limen: the banner for a lost server connection. While the connection is `resuming` it says either that the network
 * dropped or, when the server announced a restart (`session.shutdown`), that the server is restarting, with the
 * server's hint as a countdown. It is the single live region of the episode (`role="status"`: the countdown is visible
 * text outside it, so it is not read out every second) and sits under the header as a small, dismissible strip, never
 * over the dock. Media between browsers keeps running meanwhile. The end-of-session screen for a stopped server is
 * `EndState`, not this banner.
 */
export function ConnectionBanner() {
  const { t } = useI18n();
  const resuming = useRoomStore((s) => s.connection === 'resuming');
  const cause = useRoomStore((s) => s.resumeCause);
  const hintMs = useRoomStore((s) => s.reconnectAfterMs);
  const kind: BannerKind | null = !resuming ? null : cause === 'shutdown' ? 'shutdown' : 'reconnecting';
  const [dismissed, setDismissed] = useState<BannerKind | null>(null);
  useEffect(() => {
    if (kind === null) setDismissed(null); // a new episode shows the banner again
  }, [kind]);

  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (kind !== 'shutdown' || hintMs === null) {
      setLeft(null);
      return;
    }
    setLeft(Math.ceil(hintMs / 1000));
    const id = setInterval(() => {
      setLeft((n) => {
        const next = n === null ? null : Math.max(0, n - 1);
        if (next === 0) clearInterval(id); // nothing left to count: no idle ticks while still resuming
        return next;
      });
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [kind, hintMs]);

  if (kind === null || dismissed === kind) return null;
  return (
    <div className="ae-limen__banner" data-kind={kind}>
      <span role="status">
        {kind === 'shutdown'
          ? t('The server is restarting. Reconnecting automatically; calls already connected keep going.', { ns: 'toasts' })
          : t('Connection to the server lost. Reconnecting; calls already connected keep going.', { ns: 'toasts' })}
      </span>
      {kind === 'shutdown' && left !== null && left > 0 ? (
        <span className="ae-limen__banner-count">{t('in about {{seconds}} s', { ns: 'toasts', vars: { seconds: left } })}</span>
      ) : null}
      <button
        type="button"
        className="ae-limen__banner-close"
        aria-label={t('Dismiss', { ns: 'buttons' })}
        onClick={() => {
          setDismissed(kind);
        }}
      >
        <XIcon />
      </button>
    </div>
  );
}

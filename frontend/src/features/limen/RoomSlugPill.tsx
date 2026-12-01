import { useEffect, useId, useRef, useState } from 'react';

import { useButtonFlag } from '../../app/features'; // P5-T24
import { clavisService } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { CheckIcon, CopyIcon } from '../../ui/icons';
import { Tooltip } from '../../ui/Tooltip';
import { buildInviteLink } from './inviteLink';

export interface RoomSlugPillProps {
  /** Room name shown (current room, breakout included). */
  slug: string;
  /** Room the invite link points at (the main room: the room key is bound to it). Default `slug`. */
  inviteSlug?: string;
}

const COPIED_MS = 2000;

/**
 * Limen: the room slug (JetBrains Mono, rendered as text) as a one-click "copy invite link" control. The link carries
 * the `#clavis` fragment when a key is held; it is built at click time, written to the clipboard and never kept (no
 * state, attribute, label, toast or log carries it). If the Clipboard API is missing or refuses, a popover offers the
 * link in a read-only field, selected, to copy by hand.
 */
export function RoomSlugPill({ slug, inviteSlug }: RoomSlugPillProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const panelId = useId();
  // P5-T24: `buttons.main.share_room: false` leaves the slug as plain text, without the copy control
  const shareAllowed = useButtonFlag('main', 'share_room');

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const link = (): string => buildInviteLink(window.location.origin, inviteSlug ?? slug, clavisService.shareFragment());

  // The link is placed in the field as a property (never the `value` attribute) and selected for a manual copy.
  useEffect(() => {
    if (!manual) return;
    const el = field.current;
    if (el === null) return;
    el.value = link();
    el.focus();
    el.select();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuilt on open only
  }, [manual]);

  const wrap = useRef<HTMLSpanElement>(null);
  const closeManual = (refocus = true) => {
    if (field.current !== null) field.current.value = '';
    setManual(false);
    if (refocus) button.current?.focus();
  };

  // a press outside the pill closes the manual-copy popover (and empties the field)
  useEffect(() => {
    if (!manual) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && wrap.current?.contains(e.target) !== true) closeManual(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [manual]);

  const copy = async () => {
    const text = link();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // `navigator.clipboard` missing (insecure context), denied or rejected: manual copy
      if (alive.current) setManual(true);
      return;
    }
    if (!alive.current) return;
    setManual(false);
    setCopied(true);
    announce(t('Invite link copied', { ns: 'toasts' }));
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopied(false);
    }, COPIED_MS);
  };

  if (!shareAllowed)
    return (
      <span className="ae-limen__slugwrap">
        <span className="ae-limen__slug ae-limen__slug--static">
          <span className="ae-limen__slugtext">{slug}</span>
        </span>
      </span>
    );

  return (
    <span
      ref={wrap}
      className="ae-limen__slugwrap"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && manual) {
          e.stopPropagation();
          closeManual();
        }
      }}
    >
      <Tooltip content={copied ? t('Invite link copied', { ns: 'toasts' }) : t('Copy invite link', { ns: 'tooltips' })}>
        <button
          ref={button}
          type="button"
          className="ae-limen__slug"
          aria-label={t('Copy invite link for room {{slug}}', { ns: 'labels', vars: { slug } })}
          aria-expanded={manual}
          aria-controls={manual ? panelId : undefined}
          onClick={() => {
            void copy();
          }}
        >
          <span className="ae-limen__slugtext">{slug}</span>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </button>
      </Tooltip>
      {manual ? (
        <div id={panelId} className="ae-limen__popover" role="group" aria-label={t('Invite link', { ns: 'labels' })}>
          <label className="ae-limen__popover-label">
            {t('Copying did not work. Select the link and copy it by hand.', { ns: 'labels' })}
            <input ref={field} type="text" readOnly className="ae-limen__popover-field" spellCheck={false} autoComplete="off" />
          </label>
          <button type="button" className="ae-limen__popover-close" onClick={() => {
              closeManual();
            }}>
            {t('Close', { ns: 'buttons' })}
          </button>
        </div>
      ) : null}
    </span>
  );
}

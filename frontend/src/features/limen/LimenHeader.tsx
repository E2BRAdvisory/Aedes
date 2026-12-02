import type { ReactNode } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { AppSwitcher } from './AppSwitcher'; // P6-T12
import { ClavisFingerprint } from './ClavisFingerprint';
import { ConnectionBanner } from './ConnectionBanner';
import { IceStatus } from './IceStatus';
import { Monogram } from './Monogram';
import { RecordingBadge } from './RecordingBadge'; // P5-T18
import { RoomSlugPill } from './RoomSlugPill';
import { SessionTimer } from './SessionTimer'; // P5-T30
import { ShareMenu } from './ShareMenu'; // P5-T30
import { TimeLimitBadge } from './TimeLimitBadge'; // P5-T30
import './Limen.css';

export interface LimenHeaderProps {
  /** Room name used until the store knows it (the one in the URL). */
  slug: string;
  /** Existing controls of the header (moderation), after the status items. */
  children?: ReactNode;
}

/**
 * Limen: the room header (56 px). Tab order: slug (copy link), ICE status, room key, share menu, then the slot controls (the recording badge is not focusable).
 * The signaling badge says "Reconnecting" in `--text-secondary`, apart from the ICE status; it is visual only (the banner is the live region).
 */
export function LimenHeader({ slug, children }: LimenHeaderProps) {
  const { t } = useI18n();
  const roomId = useRoomStore((s) => s.roomId);
  const mainRoomId = useRoomStore((s) => s.mainRoomId);
  const signalingLost = useRoomStore((s) => s.connection === 'resuming');
  const shown = roomId ?? slug;
  return (
    <header className="ae-limen" aria-label={t('Room header', { ns: 'labels' })}>
      <Monogram />
      <RoomSlugPill slug={shown} inviteSlug={mainRoomId ?? shown} />
      <IceStatus />
      <RecordingBadge />
      <SessionTimer />
      <TimeLimitBadge />
      {signalingLost ? (
        <span className="ae-limen__signaling">
          {t('Reconnecting')}
        </span>
      ) : null}
      <span className="ae-limen__spacer" />
      <ClavisFingerprint />
      <ShareMenu inviteSlug={mainRoomId ?? shown} />
      <AppSwitcher />
      {children}
      <ConnectionBanner />
    </header>
  );
}

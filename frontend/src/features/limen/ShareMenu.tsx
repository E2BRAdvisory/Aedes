import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useButtonFlag } from '../../app/features';
import { clavisService } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { IconButton } from '../../ui/IconButton';
import { LinkIcon } from '../../ui/icons';
import { Menu, MenuItem, MenuSeparator } from '../../ui/Menu';
import { buildInviteLink } from './inviteLink';
import { buildMailto, canWebShare, openMailto, shareWithSystem } from './shareLink';

// P6-T12: the QR dialog (and the QR generator behind it) is fetched only when somebody asks for a code
const RoomQrDialog = lazy(() => import('./RoomQrDialog').then((m) => ({ default: m.RoomQrDialog })));

export interface ShareMenuProps {
  /** Room the invite points at (the main room: the room key is bound to it). */
  inviteSlug: string;
}

/**
 * Limen: "Share invite" menu. "Share..." opens the system share sheet when the browser has the Web Share API; "Send by email" opens the
 * user's mail client with a `mailto:` link.
 *
 * The room key (`#clavis`) is NOT in the link by default: an invite that travels through a mail provider or a share target would hand
 * over the key with the address. When the room has a key, two extra items say so out loud ("... with the room key") and are the only way
 * the fragment is added ([01] parity row "Email invite": clavis included only on explicit opt-in). The link is built when an item is
 * chosen, handed to the browser and never kept: no state, attribute, toast, announcement or log carries it. The words of the message
 * are translated; the link is appended after translation.
 */
export function ShareMenu({ inviteSlug }: ShareMenuProps) {
  const { t } = useI18n();
  const shareAllowed = useButtonFlag('main', 'share_room'); // P6-T12: with the flag off there is no way to the invite link, QR code included
  const [qr, setQr] = useState<'plain' | 'key' | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // re-read when the key service changes (the key arrives after the page opens)
  useSyncExternalStore(clavisService.subscribe, clavisService.getSnapshot, clavisService.getSnapshot);
  const hasKey = clavisService.shareFragment() !== '';
  const share = canWebShare();
  const label = t('Share invite', { ns: 'tooltips' });
  const link = (withKey: boolean): string => buildInviteLink(window.location.origin, inviteSlug, withKey ? clavisService.shareFragment() : '');
  const intro = (): string => t('You are invited to the room {{slug}}.', { ns: 'labels', vars: { slug: inviteSlug } });

  const system = async (withKey: boolean): Promise<void> => {
    const outcome = await shareWithSystem({ title: intro(), text: intro(), url: link(withKey) });
    if (!alive.current) return;
    if (outcome === 'failed' || outcome === 'unsupported') announce(t('Sharing did not work. Copy the invite link instead.', { ns: 'toasts' }), 'assertive');
  };
  const email = (withKey: boolean): void => {
    openMailto(buildMailto(t('Invitation to the room {{slug}}', { ns: 'labels', vars: { slug: inviteSlug } }), `${intro()}\n\n${link(withKey)}`));
  };

  if (!shareAllowed) return null;
  return (
    <>
      <Menu label={label} trigger={<IconButton data-testid="limen-share" label={label} title={label} icon={<LinkIcon size={16} />} size="sm" />}>
        {share ? (
          <MenuItem
            onSelect={() => {
              void system(false);
            }}
          >
            {t('Share…', { ns: 'buttons' })}
          </MenuItem>
        ) : null}
        <MenuItem
          onSelect={() => {
            email(false);
          }}
        >
          {t('Send by email', { ns: 'buttons' })}
        </MenuItem>
        <MenuItem
          onSelect={() => {
            setQr('plain');
          }}
        >
          {t('Show QR code', { ns: 'buttons' })}
        </MenuItem>
        {hasKey ? <MenuSeparator /> : null}
        {hasKey && share ? (
          <MenuItem
            onSelect={() => {
              void system(true);
            }}
          >
            {t('Share with the room key…', { ns: 'buttons' })}
          </MenuItem>
        ) : null}
        {hasKey ? (
          <MenuItem
            onSelect={() => {
              email(true);
            }}
          >
            {t('Send by email with the room key', { ns: 'buttons' })}
          </MenuItem>
        ) : null}
        {hasKey ? (
          <MenuItem
            onSelect={() => {
              setQr('key');
            }}
          >
            {t('Show QR code with the room key', { ns: 'buttons' })}
          </MenuItem>
        ) : null}
      </Menu>
      {qr === null ? null : (
        <Suspense fallback={null}>
          <RoomQrDialog
            open
            withKey={qr === 'key'}
            inviteSlug={inviteSlug}
            onClose={() => {
              setQr(null);
            }}
          />
        </Suspense>
      )}
    </>
  );
}

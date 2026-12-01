import { useState } from 'react';
import { useStore } from 'zustand';

import { services } from '../../app/services';
import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { Button } from '../../ui/Button';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { AvatarPicker, INITIALS_CHOICE, type AvatarChoice } from '../prejoin/AvatarPicker';
import { NameField } from '../prejoin/NameField';
import '../prejoin/Prejoin.css';
import { SettingsSection } from './fields';

function choiceOf(avatar: string | null | undefined): AvatarChoice {
  if (avatar === null || avatar === undefined || avatar === '') return INITIALS_CHOICE;
  return { kind: avatar.startsWith('data:') ? 'upload' : 'url', src: avatar };
}

const sameChoice = (a: AvatarChoice, b: AvatarChoice): boolean => a.kind === b.kind && (a.kind === 'initials' || (b.kind !== 'initials' && a.src === b.src));

/**
 * Settings tab "Profile": the name and the picture the others see (`peer.rename`). A name that comes from the sign-in
 * (`identity.nameLocked`) is shown but cannot be changed, and the server can still refuse (`peer.name_locked`,
 * `room.name_taken`): the stable code is translated and shown under the field. Nothing is applied until the server answers.
 */
export function ProfileSettings() {
  const { t, translateError } = useI18n();
  const currentName = useStore(peersStore, (s) => s.self?.name ?? '');
  const currentAvatar = useStore(peersStore, (s) => s.self?.avatar ?? null);
  const locked = useStore(roomStore, (s) => s.serverInfo?.identity.nameLocked === true);
  const [name, setName] = useState(currentName);
  const [avatar, setAvatar] = useState<AvatarChoice>(() => choiceOf(currentAvatar));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clean = name.trim();
  const tooLong = Array.from(clean).length > DisplayNameMaxLen;
  const avatarChanged = !sameChoice(avatar, choiceOf(currentAvatar));
  const dirty = clean !== currentName || avatarChanged;

  const save = (): void => {
    if (busy || locked || !dirty) return;
    if (clean === '' || tooLong) {
      setError(clean === '' ? t('Write a name first.', { ns: 'labels' }) : t('That name is too long.', { ns: 'labels' }));
      return;
    }
    setError(null);
    setBusy(true);
    // an unchanged picture is not sent; "initials" clears it (an empty string on the wire)
    const picture = avatarChanged ? (avatar.kind === 'initials' ? '' : avatar.src) : undefined;
    void (services.room.rename?.(clean, picture) ?? Promise.resolve({ ok: false as const, code: 'client.disconnected' }))
      .catch(() => ({ ok: false as const, code: 'client.disconnected' }))
      .then((outcome) => {
        setBusy(false);
        if (!outcome.ok) {
          setError(translateError(outcome.code));
          return;
        }
        settingsStore.getState().set('displayName', clean);
        toastQueue.push({ kind: 'success', message: t('Profile updated', { ns: 'toasts' }) });
        announce(t('Profile updated', { ns: 'toasts' }));
      });
  };

  return (
    <div className="st-panel">
      <SettingsSection id="profile" title={t('Your profile', { ns: 'labels' })} hint={t('The others see this name and picture.', { ns: 'labels' })}>
        <NameField
          value={name}
          onChange={(value) => {
            setName(value);
            setError(null);
          }}
          locked={locked}
          error={error}
        />
        {locked ? null : (
          <AvatarPicker
            name={clean === '' ? currentName : clean}
            choice={avatar}
            onChange={(choice) => {
              setAvatar(choice);
              setError(null);
            }}
          />
        )}
        {locked ? null : (
          <div className="st-actions">
            <Button variant="primary" onClick={save} loading={busy} disabled={!dirty || busy}>
              {t('Save profile', { ns: 'buttons' })}
            </Button>
          </div>
        )}
      </SettingsSection>
    </div>
  );
}

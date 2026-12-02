import { useI18n } from '../../i18n/react';
import { TriangleAlertIcon } from '../../ui/icons';

/** The warning that goes with "Remember on this device" ([03] 6.5): neutral surface, hairline, never a colour of the connection states. */
export function ByokStorageNotice() {
  const { t } = useI18n();
  return (
    <div className="ae-ai__warning" role="note">
      <TriangleAlertIcon size={16} aria-hidden="true" />
      <p>
        {t('Stored unencrypted in this browser. Anyone with access to this browser profile, or any script injected into this site, can read it. Use a key with spending limits. Do not enable on shared computers.', { ns: 'labels' })}
      </p>
    </div>
  );
}

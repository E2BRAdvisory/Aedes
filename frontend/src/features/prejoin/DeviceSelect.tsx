import { useId } from 'react';

import { useI18n } from '../../i18n/react';
import type { DeviceInfo } from '../../core/events/EventBus';
import { Select, type SelectOption } from '../../ui/Select';

export interface DeviceSelectProps {
  /** Visible, translated label ("Microphone"). */
  label: string;
  devices: readonly DeviceInfo[];
  /** Selected device id; `null` = system default. An id that is no longer listed shows the default. */
  value: string | null;
  onChange: (deviceId: string | null) => void;
  disabled?: boolean;
}

const DEFAULT_VALUE = '';

/** Device picker. Labels are empty until the browser grants a permission: the options are then numbered. */
export function DeviceSelect({ label, devices, value, onChange, disabled = false }: DeviceSelectProps) {
  const { t } = useI18n();
  const labelId = useId();
  const options: SelectOption[] = [
    { value: DEFAULT_VALUE, label: t('System default') },
    ...devices
      .filter((d) => d.deviceId !== '' && d.deviceId !== 'default')
      .map((d, index) => ({ value: d.deviceId, label: d.label === '' ? t('Device {{n}}', { vars: { n: index + 1 } }) : d.label })),
  ];
  const known = value !== null && options.some((o) => o.value === value);
  return (
    <div className="pj-field">
      <span id={labelId} className="pj-field__label">
        {label}
      </span>
      <Select
        labelledBy={labelId}
        value={known ? value : DEFAULT_VALUE}
        options={options}
        disabled={disabled}
        onValueChange={(next) => {
          onChange(next === DEFAULT_VALUE ? null : next);
        }}
      />
    </div>
  );
}

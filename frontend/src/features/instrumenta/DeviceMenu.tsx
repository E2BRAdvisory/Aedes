import { Fragment } from 'react';

import type { DeviceInfo } from '../../core/events/EventBus';
import { services, type DeviceKind } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { ChevronUpIcon, IconButton, Menu, MenuCheckboxItem } from '../../ui';

export interface DeviceMenuProps {
  /** Sections of the menu, in order (the microphone button offers `['mic', 'speaker']`). */
  kinds: readonly DeviceKind[];
  /** Accessible name of the opener, already translated. */
  label: string;
  testId?: string;
}

function useDeviceSection(kind: DeviceKind): { devices: readonly DeviceInfo[]; selected: string | null } {
  const devices = useMediaStore((s) => (kind === 'mic' ? s.devices.audioinput : kind === 'cam' ? s.devices.videoinput : s.devices.audiooutput));
  const selected = useMediaStore((s) => s.selected[kind]);
  return { devices, selected };
}

function Section({ kind }: { kind: DeviceKind }) {
  const { t } = useI18n();
  const { devices, selected } = useDeviceSection(kind);
  if (devices.length === 0) return null;
  const title = kind === 'mic' ? t('Microphone', { ns: 'labels' }) : kind === 'cam' ? t('Camera', { ns: 'labels' }) : t('Speaker', { ns: 'labels' });
  const fallback = (n: number): string =>
    kind === 'mic' ? t('Microphone {{n}}', { ns: 'labels', vars: { n } }) : kind === 'cam' ? t('Camera {{n}}', { ns: 'labels', vars: { n } }) : t('Speaker {{n}}', { ns: 'labels', vars: { n } });
  const choose = (deviceId: string | null): void => {
    // Failures are reported by the engine as `media.notice`; the selection shown comes from the store.
    void Promise.resolve()
      .then(() => services.media.selectDevice(kind, deviceId))
      .catch(() => undefined);
  };
  return (
    <div role="group" aria-label={title} className="ins-menu-group">
      <span className="ins-menu-group__title" aria-hidden="true">
        {title}
      </span>
      <MenuCheckboxItem checked={selected === null} onCheckedChange={() => { choose(null); }} closeOnSelect>
        {t('System default', { ns: 'labels' })}
      </MenuCheckboxItem>
      {devices.map((device, index) => (
        <MenuCheckboxItem key={device.deviceId} checked={selected === device.deviceId} onCheckedChange={() => { choose(device.deviceId); }} closeOnSelect>
          {device.label === '' ? fallback(index + 1) : device.label}
        </MenuCheckboxItem>
      ))}
    </div>
  );
}

/**
 * Quick device switcher next to the microphone and camera buttons. Device labels come from the browser: they are
 * rendered as text only. It renders nothing while the lists are empty (no permission yet / nothing plugged in).
 */
export function DeviceMenu({ kinds, label, testId }: DeviceMenuProps) {
  const mic = useMediaStore((s) => s.devices.audioinput.length);
  const cam = useMediaStore((s) => s.devices.videoinput.length);
  const speaker = useMediaStore((s) => s.devices.audiooutput.length);
  const count = { mic, cam, speaker };
  if (kinds.every((k) => count[k] === 0)) return null;
  return (
    <Menu
      label={label}
      placement="top"
      align="center"
      trigger={
        <IconButton data-dock-item="" data-testid={testId} size="sm" label={label} icon={<ChevronUpIcon size={16} />} />
      }
    >
      {kinds.map((kind) => (
        <Fragment key={kind}>
          <Section kind={kind} />
        </Fragment>
      ))}
    </Menu>
  );
}

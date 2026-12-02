import { useId } from 'react';

import { listShortcuts } from '../../app/services';
import { tNode } from '../../i18n/nodes';
import { useI18n } from '../../i18n/react';
import { useSettingsStore, settingsStore } from '../../store/settingsStore';
import { Switch } from '../../ui';
import './Shortcuts.css';

/**
 * Settings tab "Shortcuts": the keyboard shortcut table with the switches that govern it (all shortcuts, each one,
 * push-to-talk, screen-reader announcements). The table is read from the registry, so it never drifts from what the
 * keyboard really does. Keys are `<kbd>`; descriptions are translated.
 */
export function Shortcuts() {
  const { t } = useI18n();
  const uid = useId();
  const enabled = useSettingsStore((s) => s.shortcuts);
  const disabled = useSettingsStore((s) => s.disabledShortcuts);
  const ptt = useSettingsStore((s) => s.pushToTalk);
  const announcements = useSettingsStore((s) => s.announcements);
  const rows = listShortcuts();

  const describe = (action: string): string => {
    switch (action) {
      case 'mic':
        return t('Mute or unmute the microphone', { ns: 'labels' });
      case 'cam':
        return t('Turn the camera on or off', { ns: 'labels' });
      case 'screen':
        return t('Start or stop screen sharing', { ns: 'labels' });
      case 'hand':
        return t('Raise or lower your hand', { ns: 'labels' });
      case 'chat':
        return t('Open or close the chat', { ns: 'labels' });
      case 'settings':
        return t('Open the settings', { ns: 'labels' });
      case 'leave':
        return t('Leave the room', { ns: 'labels' });
      case 'record':
        return t('Start or stop recording', { ns: 'labels' });
      case 'emoji':
        return t('Open the emoji reactions', { ns: 'labels' });
      case 'shortcuts':
        return t('Show the keyboard shortcuts', { ns: 'labels' });
      case 'whiteboard':
        return t('Open or close the whiteboard', { ns: 'labels' });
      case 'editor':
        return t('Open or close the shared document', { ns: 'labels' });
      default:
        return action;
    }
  };

  const setAction = (action: string, on: boolean): void => {
    const next = on ? disabled.filter((a) => a !== action) : disabled.includes(action) ? disabled : [...disabled, action];
    settingsStore.getState().set('disabledShortcuts', next);
  };

  return (
    <div className="sc">
      <Switch
        checked={enabled}
        onCheckedChange={(on) => settingsStore.getState().set('shortcuts', on)}
        label={t('Keyboard shortcuts', { ns: 'labels' })}
      />
      <p className="sc__hint">{t('Shortcuts are paused while you type, while a dialog or menu is open and when a modifier key is held.', { ns: 'labels' })}</p>
      <table className="sc__table" aria-label={t('Keyboard shortcuts', { ns: 'labels' })}>
        <thead>
          <tr>
            <th scope="col">{t('Key', { ns: 'labels' })}</th>
            <th scope="col">{t('Action', { ns: 'labels' })}</th>
            <th scope="col">{t('Enabled', { ns: 'labels' })}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const text = describe(row.action);
            return (
              <tr key={row.action}>
                <td>
                  <kbd className="sc__key">{row.key.toUpperCase()}</kbd>
                </td>
                <td id={`${uid}-${row.action}`}>{text}</td>
                <td>
                  <Switch
                    checked={!disabled.includes(row.action)}
                    disabled={!enabled}
                    aria-labelledby={`${uid}-${row.action}`}
                    onCheckedChange={(on) => {
                      setAction(row.action, on);
                    }}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Switch
        checked={ptt}
        onCheckedChange={(on) => settingsStore.getState().set('pushToTalk', on)}
        label={t('Push-to-talk', { ns: 'labels' })}
      />
      <p className="sc__hint">
        {tNode(t, 'Hold {{key}} or press and hold the microphone button to talk; release to mute again.', { ns: 'labels' }, { key: <kbd className="sc__key">{t('Space', { ns: 'labels' })}</kbd> })}
      </p>
      <Switch
        checked={announcements}
        onCheckedChange={(on) => settingsStore.getState().set('announcements', on)}
        label={t('Announce joins, leaves, raised hands and chat messages to screen readers', { ns: 'labels' })}
      />
    </div>
  );
}

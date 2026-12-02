import { useI18n } from '../../../i18n/react';
import { useChatStore } from '../../../store/chatStore';
import { IconButton } from '../../../ui/IconButton';
import { DownloadIcon } from '../../../ui/icons';
import { toastQueue } from '../../../ui/toastQueue';
import { hasExportable, saveChatExport } from './exportChat';

/** Saves the chat as a JSON file, grouped per conversation. Disabled while there is nothing to save. */
export function ExportButton() {
  const { t } = useI18n();
  const any = useChatStore((s) => hasExportable(s.messages));
  return (
    <IconButton
      size="sm"
      label={t('Save the chat as a file', { ns: 'tooltips' })}
      icon={<DownloadIcon size={14} />}
      disabled={!any}
      onClick={() => {
        if (!saveChatExport()) toastQueue.push({ id: 'chat:export', kind: 'error', message: t('The chat could not be saved', { ns: 'toasts' }) });
      }}
    />
  );
}

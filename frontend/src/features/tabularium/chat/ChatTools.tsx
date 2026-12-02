import { useRef, useState, useSyncExternalStore } from 'react';

import { useButtonFlag } from '../../../app/features';
import { useI18n } from '../../../i18n/react';
import { chatStore, useChatStore } from '../../../store/chatStore';
import { TABULARIUM_WIDTH_DEFAULT, uiStore } from '../../../store/uiStore';
import { useStore } from 'zustand';
import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import { IconButton } from '../../../ui/IconButton';
import { MaximizeIcon, MinimizeIcon, TrashIcon, XIcon } from '../../../ui/icons';
import { tabulariumMaxFor } from '../Drawer';
import { ExportButton } from './Export';

const subscribeViewport = (notify: () => void): (() => void) => {
  window.addEventListener('resize', notify);
  return () => {
    window.removeEventListener('resize', notify);
  };
};
const viewportWidth = (): number => window.innerWidth;

/** The width the drawer had before "Maximise" (restored by the same button). */
let widthBeforeMaximise = TABULARIUM_WIDTH_DEFAULT;

/**
 * The controls of the chat: save, clear (this browser only), maximise / restore the drawer and close it (minimise). The drawer's own
 * handle keeps dragging it to any width. Save and clear obey `chat.export` and `chat.clear`.
 */
export function ChatTools() {
  const { t } = useI18n();
  const canExport = useButtonFlag('chat', 'export');
  const canClear = useButtonFlag('chat', 'clear');
  const width = useStore(uiStore, (s) => s.tabularium.width);
  const max = tabulariumMaxFor(useSyncExternalStore(subscribeViewport, viewportWidth, () => 0));
  const maximised = width >= max;
  const any = useChatStore((s) => s.messages.length > 0);
  const [confirming, setConfirming] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);

  return (
    <div className="ae-chat__tools" role="toolbar" aria-label={t('Chat tools', { ns: 'labels' })}>
      {canExport && <ExportButton />}
      {canClear && (
        <IconButton
          size="sm"
          label={t('Clear the chat', { ns: 'tooltips' })}
          icon={<TrashIcon size={14} />}
          disabled={!any}
          onClick={() => {
            setConfirming(true);
          }}
        />
      )}
      <IconButton
        size="sm"
        label={maximised ? t('Restore the chat size', { ns: 'tooltips' }) : t('Maximise the chat', { ns: 'tooltips' })}
        icon={maximised ? <MinimizeIcon size={14} /> : <MaximizeIcon size={14} />}
        pressed={maximised}
        onClick={() => {
          if (maximised) uiStore.getState().setTabulariumWidth(widthBeforeMaximise);
          else {
            widthBeforeMaximise = width;
            uiStore.getState().setTabulariumWidth(max);
          }
        }}
      />
      <IconButton
        size="sm"
        label={t('Minimise the chat', { ns: 'tooltips' })}
        icon={<XIcon size={14} />}
        onClick={() => {
          uiStore.getState().closeTabularium();
        }}
      />
      <Dialog
        open={confirming}
        role="alertdialog"
        size="sm"
        title={t('Clear the chat?', { ns: 'labels' })}
        description={t('This removes the messages from this browser only. The others keep theirs.', { ns: 'labels' })}
        closeLabel={t('Close', { ns: 'buttons' })}
        initialFocusRef={cancel}
        onClose={() => {
          setConfirming(false);
        }}
        footer={
          <>
            <Button
              ref={cancel}
              variant="ghost"
              onClick={() => {
                setConfirming(false);
              }}
            >
              {t('Cancel', { ns: 'buttons' })}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                chatStore.getState().clear();
                setConfirming(false);
              }}
            >
              {t('Clear', { ns: 'buttons' })}
            </Button>
          </>
        }
      />
    </div>
  );
}

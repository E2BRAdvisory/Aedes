import { useRef, useState, type KeyboardEvent } from 'react';

import { getChat } from '../../../app/services';
import { useButtonFlag } from '../../../app/features';
import { useI18n } from '../../../i18n/react';
import { chatStore, useChatStore, type ChatMessage } from '../../../store/chatStore';
import { Button } from '../../../ui/Button';
import { IconButton } from '../../../ui/IconButton';
import { CopyIcon, EllipsisIcon, LanguagesIcon, PencilIcon, PinIcon, TrashIcon, VolumeIcon } from '../../../ui/icons';
import { Menu, MenuItem, MenuSeparator } from '../../../ui/Menu';
import { toastQueue } from '../../../ui/toastQueue';
import { useMessageTranslation } from './extrasState';
import { notifyMissed } from './notifyMissed';
import { speak, ttsAvailable } from './tts';

export interface MessageMenuProps {
  message: ChatMessage;
  /** The local user wrote it (decided by the caller from the store, never from the payload). */
  own: boolean;
  onEdit: () => void;
  /** Opens the language choice under the message (`MessageTranslate`): the one entry point of the translation of a message. */
  onTranslate?: (() => void) | undefined;
}

/**
 * The actions of one message. Copy, read aloud and pin work on any message, translate on those of the others; edit and delete only on the local user's own (the
 * receivers check the channel owner again) and only while `chat.edit_delete` is on. A deleted message has no menu.
 */
export function MessageMenu({ message, own, onEdit, onTranslate }: MessageMenuProps) {
  const { t, language } = useI18n();
  const canEditDelete = useButtonFlag('chat', 'edit_delete');
  const pinned = useChatStore((s) => s.pinned === message.id);
  const translation = useMessageTranslation();
  if (message.deleted) return null;

  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (clipboard === undefined) {
      toastQueue.push({ id: 'chat:copy', kind: 'error', message: t('Copying is not available here', { ns: 'toasts' }) });
      return;
    }
    clipboard.writeText(message.text).then(
      () => {
        toastQueue.push({ id: 'chat:copy', kind: 'success', message: t('Message copied', { ns: 'toasts' }) });
      },
      () => {
        toastQueue.push({ id: 'chat:copy', kind: 'error', message: t('Copying is not available here', { ns: 'toasts' }) });
      },
    );
  };
  const remove = () => {
    void getChat()
      .remove(message.id)
      .then((r) => {
        if (!r.ok) toastQueue.push({ id: 'chat:delete', kind: 'error', message: t('The message could not be deleted', { ns: 'toasts' }) });
        else notifyMissed(t, r.missed);
      });
  };
  const mayChange = own && canEditDelete && message.failed !== true;

  return (
    <Menu
      label={t('Message actions', { ns: 'tooltips' })}
      trigger={<IconButton size="sm" label={t('Message actions', { ns: 'tooltips' })} icon={<EllipsisIcon size={14} />} className="ae-chat__menu" />}
    >
      <MenuItem icon={<CopyIcon size={14} />} onSelect={copy}>
        {t('Copy text', { ns: 'buttons' })}
      </MenuItem>
      {ttsAvailable() && (
        <MenuItem
          icon={<VolumeIcon size={14} />}
          onSelect={() => {
            if (!speak(message.text, language)) toastQueue.push({ id: 'chat:tts', kind: 'error', message: t('Reading aloud is not available here', { ns: 'toasts' }) });
          }}
        >
          {t('Read aloud', { ns: 'buttons' })}
        </MenuItem>
      )}
      {translation && !own && message.kind !== 'gif' && onTranslate !== undefined && (
        <MenuItem icon={<LanguagesIcon size={14} />} onSelect={onTranslate}>
          {t('Translate', { ns: 'buttons' })}
        </MenuItem>
      )}
      <MenuItem
        icon={<PinIcon size={14} />}
        onSelect={() => {
          chatStore.getState().setPinned(pinned ? null : message.id);
        }}
      >
        {pinned ? t('Unpin', { ns: 'buttons' }) : t('Pin', { ns: 'buttons' })}
      </MenuItem>
      {mayChange && <MenuSeparator />}
      {mayChange && (
        <MenuItem icon={<PencilIcon size={14} />} onSelect={onEdit}>
          {t('Edit', { ns: 'buttons' })}
        </MenuItem>
      )}
      {mayChange && (
        <MenuItem icon={<TrashIcon size={14} />} tone="danger" onSelect={remove}>
          {t('Delete', { ns: 'buttons' })}
        </MenuItem>
      )}
    </Menu>
  );
}

/** The box that replaces a message while its author edits it: Enter saves, Escape cancels, Shift+Enter writes a new line. */
export function EditBox({ message, onDone }: { message: ChatMessage; onDone: () => void }) {
  const { t } = useI18n();
  const [text, setText] = useState(message.text);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const save = () => {
    if (busy.current) return;
    if (text === message.text) {
      onDone();
      return;
    }
    busy.current = true;
    void getChat()
      .edit(message.id, text)
      .then((r) => {
        busy.current = false;
        if (r.ok) {
          notifyMissed(t, r.missed);
          onDone();
          return;
        }
        setError(
          r.code === 'empty'
            ? t('Write a message first', { ns: 'labels' })
            : r.code === 'too_long'
              ? t('The message is too long', { ns: 'labels' })
              : t('The message could not be edited', { ns: 'labels' }),
        );
      });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onDone();
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      save();
    }
  };

  return (
    <div className="ae-chat__edit">
      <textarea
        className="ae-chat__input"
        rows={2}
        value={text}
        aria-label={t('Edit message', { ns: 'labels' })}
        autoFocus
        onChange={(event) => {
          setText(event.currentTarget.value);
          if (error !== null) setError(null);
        }}
        onKeyDown={onKeyDown}
      />
      <p className="ae-chat__note" data-kind={error === null ? undefined : 'error'} role={error === null ? undefined : 'alert'}>
        {error ?? ''}
      </p>
      <div className="ae-chat__edit-actions">
        <Button variant="ghost" size="sm" onClick={onDone}>
          {t('Cancel', { ns: 'buttons' })}
        </Button>
        <Button variant="primary" size="sm" onClick={save}>
          {t('Save', { ns: 'buttons' })}
        </Button>
      </div>
    </div>
  );
}

import { lazy, Suspense, useId, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { IconButton } from '../../ui/IconButton';
import { SmileIcon } from '../../ui/icons';
import { insertEmoji } from './insertEmoji';

// the grid is shared with the chat composer; it loads when the button is first pressed
const EmojiPicker = lazy(() => import('../tabularium/chat/EmojiPicker').then((m) => ({ default: m.EmojiPicker })));

export interface EmojiNameProps {
  value: string;
  onChange: (value: string) => void;
  /** The name input: the emoji goes where its caret is, and focus returns to it. */
  getInput: () => HTMLInputElement | null;
}

/**
 * Prejoin: a button that opens the emoji grid of the chat to put an emoji into the display name. The emoji goes in place of the selection;
 * what would push the name over the limit (64 code points, as the server counts) is refused out loud. The name stays plain text.
 */
export function EmojiName({ value, onChange, getInput }: EmojiNameProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  // the same words as the chat composer's button; not "... to your name": a label search for the name field must find one control
  const label = t('Insert an emoji', { ns: 'tooltips' });

  const close = () => {
    setOpen(false);
    getInput()?.focus();
  };
  const pick = (emoji: string) => {
    const input = getInput();
    const at = input?.selectionStart ?? value.length;
    const to = input?.selectionEnd ?? at;
    const next = insertEmoji(value, emoji, at, to);
    if (next === null) {
      announce(t('The name is too long for another emoji.', { ns: 'toasts' }), 'assertive');
      return;
    }
    onChange(next.value);
    setOpen(false);
    // the controlled value lands on the next render; put the caret after the emoji once it has
    requestAnimationFrame(() => {
      const el = getInput();
      if (el === null) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  return (
    <>
      <IconButton
        label={label}
        title={label}
        size="sm"
        icon={<SmileIcon size={16} />}
        pressed={open}
        aria-controls={open ? panelId : undefined}
        data-testid="prejoin-emoji"
        onClick={() => {
          setOpen((v) => !v);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            close();
          }
        }}
      />
      {open ? (
        <div id={panelId} className="pj-emoji">
          <Suspense fallback={null}>
            <EmojiPicker label={t('Emoji', { ns: 'labels' })} onPick={pick} onClose={close} />
          </Suspense>
        </div>
      ) : null}
    </>
  );
}

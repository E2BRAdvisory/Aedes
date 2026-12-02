import { useButtonFlag } from '../../../app/features';
import { lazy, Suspense, useEffect, useId, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';

import { getChat, type ChatSendFailure } from '../../../app/services';
import { useI18n } from '../../../i18n/react';
import { ChatTextMaxLen } from '../../../core/signaling/protocol.gen';
import { Button } from '../../../ui/Button';
import { IconButton } from '../../../ui/IconButton';
import { SendIcon, SmileIcon } from '../../../ui/icons';
import { EmojiPicker } from './EmojiPicker';
import { useGifAvailable } from './extrasState'; // P5-T03
import { ComposerTranslateLazy } from './TranslateLazy'; // P5-T03
import { askFromComposer, failureText as aiFailureText, interceptAI, useAIAccess } from '../../ai-assistant'; // P5-T26
import { readDraft, writeDraft } from './drafts';
import { peerNameNow, selfIdNow, usePeerName } from './names';

// P5-T03: the picker is fetched when it is first opened
const GifPicker = lazy(() => import('./GifPicker').then((m) => ({ default: m.GifPicker })));

/** The counter appears when fewer than this many code points are left. */
const COUNTER_FROM_LEFT = 400;

export interface ComposerProps {
  /** `all`, `ai` or the peer id of a private conversation. */
  conversation: string;
  /** The conversation cannot take messages (the participant left, the assistant answers in its own tab). */
  disabledText?: string | undefined;
}

type Notice = { kind: 'error' | 'info'; text: string };

const codePoints = (s: string): number => Array.from(s).length;

/**
 * The message box. Enter sends, Shift+Enter writes a new line (a composition in progress is never cut by Enter). The text is
 * validated by the chat engine with the server's rules; a message it refuses comes back into the box with the reason. The unsent
 * text of each conversation is kept while the panel is away (`drafts.ts`). Mount with `key={conversation}`.
 */
export function Composer({ conversation, disabledText }: ComposerProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const inputId = useId();
  const noteId = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const selfId = selfIdNow();
  const isPrivate = conversation !== 'all' && conversation !== 'ai';
  const peerName = usePeerName(conversation);
  const [text, setText] = useState(() => readDraft(selfId, conversation));
  const [notice, setNotice] = useState<Notice | null>(null);
  const canEmoji = useButtonFlag('chat', 'emoji');
  const [picking, setPicking] = useState(false);
  const caret = useRef<number | null>(null);
  // the caret goes after the emoji that was inserted, once the new text is in the box
  useEffect(() => {
    const at = caret.current;
    if (at === null) return;
    caret.current = null;
    area.current?.setSelectionRange(at, at);
  }, [text]);
  const [gifOpen, setGifOpen] = useState(false); // P5-T03
  const gifAvailable = useGifAvailable(); // P5-T03
  const gifButton = useRef<HTMLButtonElement>(null); // P5-T03
  const aiAccess = useAIAccess(); // P5-T26: `@ai question` goes to the assistant while it is on for this participant

  const length = codePoints(text);
  const tooLong = length > ChatTextMaxLen;
  const left = ChatTextMaxLen - length;
  const disabled = disabledText !== undefined;
  const canSend = !disabled && text.trim() !== '' && !tooLong;

  const change = (value: string) => {
    setText(value);
    writeDraft(selfId, conversation, value);
    if (notice !== null) setNotice(null);
  };

  const failureText = (code: ChatSendFailure): string => {
    switch (code) {
      case 'too_long':
        return t('The message is too long', { ns: 'labels' });
      case 'invalid':
        return t('The message contains characters that cannot be sent', { ns: 'labels' });
      case 'peer_not_found':
        return t('That participant is no longer in the room', { ns: 'labels' });
      case 'not_in_room':
        return t('You are not connected to the room', { ns: 'labels' });
      case 'undelivered':
        return t('The message was not delivered to anybody', { ns: 'labels' });
      case 'empty':
        return t('Write a message first', { ns: 'labels' });
    }
  };

  /** Inserts at the selection (or the end), never inside a surrogate pair: the selection of a textarea always sits between code units of whole characters the user placed it on. */
  const insert = (emoji: string) => {
    const el = area.current;
    const from = el?.selectionStart ?? text.length;
    const to = el?.selectionEnd ?? text.length;
    caret.current = from + emoji.length;
    change(text.slice(0, from) + emoji + text.slice(to));
    el?.focus();
  };

  const submit = () => {
    if (!canSend) return;
    const value = text;
    // P5-T26: `@ai question` / `/ai question` is not a chat message: it is asked to the assistant, which answers in its own tab
    const ai = interceptAI(value, aiAccess.chat && !isPrivate && conversation !== 'ai');
    if (ai.kind === 'ask') {
      setText('');
      writeDraft(selfId, conversation, '');
      void askFromComposer(ai.question).then((failure) => {
        if (failure === null) return;
        setText((current) => (current === '' ? value : current)); // nothing was asked: the text goes back
        writeDraft(selfId, conversation, value);
        setNotice({ kind: 'error', text: aiFailureText(i18n, failure.code, failure.retryAfterSeconds) });
        area.current?.focus();
      });
      return;
    }
    // the box empties at once: the engine shows the message in the list in the same tick, and gives the text back if it refuses it
    setText('');
    writeDraft(selfId, conversation, '');
    void getChat()
      .send(isPrivate ? { text: value, to: conversation } : { text: value })
      .then((result) => {
        if (!result.ok) {
          // 'undelivered' leaves the message in the list, marked as not delivered; a refusal never reached the list: the text returns
          if (result.code !== 'undelivered') {
            setText((current) => (current === '' ? value : current));
            writeDraft(selfId, conversation, value);
            area.current?.focus();
          }
          setNotice({ kind: 'error', text: failureText(result.code) });
          return;
        }
        if (result.missed.length > 0) {
          const names = result.missed.map((id) => peerNameNow(id) ?? t('A participant', { ns: 'labels' })).join(', ');
          setNotice({ kind: 'info', text: t('Not delivered to {{names}}', { ns: 'labels', vars: { names } }) });
        }
      });
  };

  const onSubmit = (event: SyntheticEvent) => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  const placeholder = isPrivate ? t('Message {{name}} privately', { ns: 'labels', vars: { name: peerName ?? t('A participant', { ns: 'labels' }) } }) : t('Message everyone', { ns: 'labels' });

  return (
    <form className="ae-chat__composer" onSubmit={onSubmit}>
      <label htmlFor={inputId} className="ae-visually-hidden">
        {t('Message', { ns: 'labels' })}
      </label>
      <textarea
        ref={area}
        id={inputId}
        className="ae-chat__input"
        translate="no"
        rows={2}
        value={text}
        placeholder={disabled ? disabledText : placeholder}
        disabled={disabled}
        aria-invalid={tooLong ? true : undefined}
        aria-describedby={noteId}
        autoComplete="off"
        spellCheck
        onChange={(event) => {
          change(event.currentTarget.value);
        }}
        onKeyDown={onKeyDown}
      />
      {picking && canEmoji && !disabled && (
        <EmojiPicker
          className="ae-chat__emoji-panel"
          label={t('Emoji', { ns: 'labels' })}
          onPick={insert}
          onClose={() => {
            setPicking(false);
            area.current?.focus();
          }}
        />
      )}
      {gifOpen && !disabled && (
        <Suspense fallback={null}>
          <GifPicker
            conversation={conversation}
            onClose={() => {
              setGifOpen(false);
              gifButton.current?.focus();
            }}
            onFailed={(code) => {
              setNotice({ kind: 'error', text: failureText(code as ChatSendFailure) });
            }}
          />
        </Suspense>
      )}
      <div className="ae-chat__composer-bar">
        {canEmoji && (
          <IconButton
            size="sm"
            label={t('Insert an emoji', { ns: 'tooltips' })}
            icon={<SmileIcon size={14} />}
            pressed={picking}
            disabled={disabled}
            onClick={() => {
              setGifOpen(false);
              setPicking((v) => !v);
            }}
          />
        )}
        {gifAvailable && (
          <Button
            ref={gifButton}
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-expanded={gifOpen}
            onClick={() => {
              setPicking(false);
              setGifOpen((v) => !v);
            }}
          >
            {t('GIF', { ns: 'buttons' })}
          </Button>
        )}
        <ComposerTranslateLazy text={text} disabled={disabled} onTranslated={(out) => { change(out); area.current?.focus(); }} />
        <p id={noteId} className="ae-chat__note" data-kind={tooLong ? 'error' : (notice?.kind ?? undefined)} role={notice?.kind === 'error' || tooLong ? 'alert' : 'status'}>
          {tooLong ? t('The message is too long', { ns: 'labels' }) : (notice?.text ?? '')}
        </p>
        {(left <= COUNTER_FROM_LEFT || tooLong) && (
          <span className="ae-chat__counter" data-over={tooLong ? '' : undefined}>
            {length}/{ChatTextMaxLen}
          </span>
        )}
        <Button type="submit" variant="primary" size="sm" startIcon={<SendIcon size={14} />} disabled={!canSend}>
          {t('Send', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}

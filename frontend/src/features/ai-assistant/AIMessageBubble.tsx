import { useEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { Button } from '../../ui/Button';
import { CheckIcon, CopyIcon, SendIcon } from '../../ui/icons';
import { MessageBody } from '../tabularium/chat/MessageBody';
import { copyText } from './clipboard';
import { failureText } from './failureText';
import { useCountdown } from './useAIStream';

export interface AIMessageBubbleProps {
  /** `user`: what somebody asked (plain text); `assistant`: the answer (sanitised Markdown). */
  role: 'user' | 'assistant';
  text: string;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  /** Who asked (a broadcast question) or "You". */
  author?: string | undefined;
  /** "provider · model" of an answer; it is also the label that tells a reader this was written by a model. */
  provenance?: string | undefined;
  /** This answer was asked by somebody else and came through the room (broadcast). */
  broadcast?: boolean | undefined;
  errorCode?: string | null | undefined;
  retryAfterSeconds?: number | undefined;
  /** "Share answer to room": absent when the participant cannot. */
  onShare?: (() => void) | undefined;
  /** Stable key of the bubble (restarts the retry countdown). */
  id: string;
}

/**
 * One line of the assistant thread. The answer is Markdown rendered by the chat's pipeline (`react-markdown` + `rehype-sanitize`: no raw HTML,
 * no images, links open with `rel="noopener noreferrer nofollow"`); what a person asked is text. While it streams the container is not a live
 * region (token-by-token speech would be noise): the panel announces "answer ready" once, on completion.
 */
export function AIMessageBubble({ role, text, status, author, provenance, broadcast, errorCode, retryAfterSeconds, onShare, id }: AIMessageBubbleProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    },
    [],
  );
  const left = useCountdown(status === 'error' ? retryAfterSeconds : undefined, id);

  const copy = (): void => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      announce(t('Copied', { ns: 'labels' }));
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => {
        setCopied(false);
      }, 1500);
    });
  };

  const streaming = status === 'streaming';
  return (
    <article className="ae-ai__bubble" data-role={role} data-status={status} aria-busy={streaming || undefined}>
      <header className="ae-ai__meta">
        <span className="ae-ai__author">{role === 'user' ? (author ?? t('You', { ns: 'labels' })) : t('Assistant', { ns: 'labels' })}</span>
        {provenance !== undefined && provenance !== '' && <span className="ae-ai__provenance">{provenance}</span>}
        {role === 'assistant' && broadcast === true && <span className="ae-ai__badge">{t('Shared with the room', { ns: 'labels' })}</span>}
      </header>
      {role === 'user' ? (
        <p className="ae-ai__prompt" dir="auto">
          {text}
        </p>
      ) : (
        text !== '' && <MessageBody text={text} />
      )}
      {streaming && (
        <p className="ae-ai__typing">
          <span className="ae-ai__caret" aria-hidden="true" />
          {t('The assistant is answering…', { ns: 'labels' })}
        </p>
      )}
      {status === 'cancelled' && <p className="ae-ai__note">{t('Stopped', { ns: 'labels' })}</p>}
      {status === 'error' && (
        <p className="ae-ai__error" role="alert">
          {failureText(i18n, errorCode ?? 'internal', left > 0 ? left : undefined)}
        </p>
      )}
      {role === 'assistant' && status === 'done' && text !== '' && (
        <div className="ae-ai__actions">
          <Button variant="ghost" size="sm" startIcon={copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />} onClick={copy}>
            {copied ? t('Copied', { ns: 'labels' }) : t('Copy', { ns: 'buttons' })}
          </Button>
          {onShare !== undefined && (
            <Button variant="ghost" size="sm" startIcon={<SendIcon size={14} />} onClick={onShare}>
              {t('Share answer to room', { ns: 'buttons' })}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

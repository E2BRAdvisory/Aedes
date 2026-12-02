import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useI18n } from '../../../i18n/react';
import { chatStore, useChatStore, type ChatMessage } from '../../../store/chatStore';
import { Button } from '../../../ui/Button';
import { ArrowRightIcon, CircleAlertIcon } from '../../../ui/icons';
import { cx } from '../../../ui/internal/cx';
import { MessageBody } from './MessageBody';
import { EditBox, MessageMenu } from './MessageMenu';
import { usePeerName, useSelfId } from './names';
import { Reactions } from './Reactions';
import { isGifCdnUrl } from '../../../app/services'; // P5-T03
import { MessageTranslateLazy } from './TranslateLazy'; // P5-T03

/** Messages rendered at first; older ones come with "Show earlier messages" (the store keeps up to 2000, each is a Markdown tree). */
export const MESSAGES_PAGE = 200;
/** Distance from the bottom (px) within which the list follows new messages. */
const FOLLOW_SLACK_PX = 48;

export interface MessageListProps {
  conversation: string;
}

/**
 * The messages of one conversation, oldest first, as a `role="log"` list. The list follows new messages while the reader is at the
 * bottom; when they have scrolled up it stays put and a "New messages" button brings them down. Incoming messages are announced by
 * `store/liveAnnouncements`, so the log itself is not a live region (it would be read twice).
 */
export function MessageList({ conversation }: MessageListProps) {
  const { t } = useI18n();
  const messages = useChatStore((s) => s.messages);
  const shown = messages.filter((m) => m.conversation === conversation);
  const [pages, setPages] = useState(1);
  const visible = shown.slice(-MESSAGES_PAGE * pages);
  const hidden = shown.length - visible.length;

  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [behind, setBehind] = useState(false);

  const toBottom = useCallback(() => {
    const el = box.current;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setBehind(false);
  }, []);

  // a conversation opens at its newest message
  useLayoutEffect(() => {
    setPages(1);
    toBottom();
  }, [conversation, toBottom]);

  const last = visible[visible.length - 1]?.id;
  useLayoutEffect(() => {
    if (atBottom.current) toBottom();
    else setBehind(true);
  }, [last, toBottom]);

  // once the reader has seen the newest messages, they are read
  useEffect(() => {
    chatStore.getState().markRead(conversation);
  }, [conversation, last]);

  const onScroll = () => {
    const el = box.current;
    if (el === null) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
    atBottom.current = near;
    if (near) setBehind(false);
  };

  return (
    <div className="ae-chat__log-wrap">
      <div ref={box} className="ae-chat__log" translate="no" role="log" aria-live="off" aria-label={t('Chat messages', { ns: 'labels' })} tabIndex={0} onScroll={onScroll}>
        {hidden > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setPages((p) => p + 1);
            }}
          >
            {t('Show earlier messages', { ns: 'buttons' })}
          </Button>
        )}
        {visible.length === 0 ? (
          <p className="ae-chat__empty">{t('No messages yet. Say hello.', { ns: 'labels' })}</p>
        ) : (
          <ol className="ae-chat__messages">
            {visible.map((m) => (
              <MessageItem key={m.id} message={m} />
            ))}
          </ol>
        )}
      </div>
      {behind && (
        <Button variant="primary" size="sm" className="ae-chat__jump" endIcon={<ArrowRightIcon size={14} className="ae-chat__jump-icon" />} onClick={toBottom}>
          {t('New messages', { ns: 'buttons' })}
        </Button>
      )}
    </div>
  );
}

function timeLabel(ts: number, language: string): string {
  const date = new Date(ts);
  try {
    return date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
}

const MessageItem = memo(function MessageItem({ message: m }: { message: ChatMessage }) {
  const { t, language } = useI18n();
  const selfId = useSelfId();
  const own = m.from === selfId;
  const live = usePeerName(m.from);
  const author = own ? t('You', { ns: 'labels' }) : (live ?? t('Former participant', { ns: 'labels' }));
  const isPrivate = m.conversation !== 'all' && m.conversation !== 'ai';
  const [editing, setEditing] = useState(false);
  const [translating, setTranslating] = useState(false); // P5-T03: opened by the "Translate" item of the menu
  const item = useRef<HTMLLIElement>(null);
  const closeTranslate = () => {
    setTranslating(false);
    item.current?.querySelector<HTMLElement>('.ae-chat__menu')?.focus(); // the focus returns to where the choice started
  };
  const gifOk = m.kind === 'gif' && isGifCdnUrl(m.gifUrl); // P5-T03: only the CDN allow-list is ever fetched
  return (
    <li ref={item} className={cx('ae-chat__message', own && 'is-own')} data-own={own ? '' : undefined} data-private={isPrivate ? '' : undefined} data-failed={m.failed === true ? '' : undefined} data-kind={m.kind}>
      <div className="ae-chat__meta">
        <span className="ae-chat__author">{author}</span>
        <time className="ae-chat__time" dateTime={new Date(m.ts).toISOString()}>
          {timeLabel(m.ts, language)}
        </time>
        {m.editedTs !== null && !m.deleted && <span className="ae-chat__flag">{t('(edited)', { ns: 'labels' })}</span>}
        <MessageMenu message={m} own={own} onEdit={() => { setEditing(true); }} onTranslate={() => { setTranslating(true); }} />
      </div>
      {m.deleted ? (
        <p className="ae-chat__tombstone">{t('This message was deleted.', { ns: 'labels' })}</p>
      ) : editing && own ? (
        <EditBox message={m} onDone={() => { setEditing(false); }} />
      ) : (
        <>
          {gifOk && (
            <img className="ae-chat__gif-image" src={m.gifUrl} alt={m.text} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
          )}
          {!gifOk && <MessageBody text={m.text} />}
          {!own && <MessageTranslateLazy message={m} open={translating} onClose={closeTranslate} />}
        </>
      )}
      <Reactions message={m} />
      {m.failed === true && (
        <p className="ae-chat__failed" role="status">
          <CircleAlertIcon size={14} aria-hidden="true" /> {t('Not delivered', { ns: 'labels' })}
        </p>
      )}
    </li>
  );
});

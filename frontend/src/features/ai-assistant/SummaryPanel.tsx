import { useId, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { aiStore, useAIStore } from '../../store/aiStore';
import { useRoomStore } from '../../store/roomStore';
import { announce } from '../../ui/announcer';
import { Button } from '../../ui/Button';
import { CopyIcon, DownloadIcon, SendIcon, SparklesIcon } from '../../ui/icons';
import { Switch } from '../../ui/Switch';
import { MessageBody } from '../tabularium/chat/MessageBody';
import { copyText } from './clipboard';
import { failureText } from './failureText';
import { cancelSummary, resolveTarget, shareToRoom, summarizeMeeting } from './runner';
import { useCountdown } from './useAIStream';

/** File name of the downloaded summary: `meeting-summary-2026-12-02.md`. */
export const summaryFileName = (now: Date = new Date()): string => `meeting-summary-${now.toISOString().slice(0, 10)}.md`;

/**
 * "Summarize meeting" ([03] 5.4): the final captions and, if the participant includes them, the room chat go to the summary route; the Markdown
 * streams back. Copy, download as `.md` and share to the chat. The first summary in a room asks for a one-click confirmation that says where the
 * text goes (and, with `#clavis`, that the AI channel is not end-to-end encrypted).
 */
export function SummaryPanel() {
  const i18n = useI18n();
  const { t, language } = i18n;
  const job = useAIStore((s) => s.summaryJob);
  const consent = useAIStore((s) => s.consent.summary);
  const clavis = useRoomStore((s) => s.clavis.enabled);
  const [includeChat, setIncludeChat] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const noteId = useId();
  const left = useCountdown(job.status === 'error' ? job.retryAfterSeconds : undefined, 'summary');
  const target = resolveTarget();
  const providerName = typeof target === 'string' ? t('the AI provider', { ns: 'labels' }) : (target.providerName ?? t('your own endpoint', { ns: 'labels' }));

  const start = (): void => {
    setNotice(null);
    void summarizeMeeting({ language, includeChat }).then((out) => {
      if (!out.ok) setNotice(failureText(i18n, out.code));
      else announce(t('Summary ready', { ns: 'labels' }));
    });
  };

  const download = (): void => {
    const url = URL.createObjectURL(new Blob([job.text], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = summaryFileName();
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  };

  const share = (): void => {
    void shareToRoom(`${t('AI-generated meeting summary', { ns: 'labels' })}\n\n${job.text}`).then((r) => {
      setNotice(r.ok ? t('Summary shared with the room', { ns: 'labels' }) : failureText(i18n, 'undelivered'));
    });
  };

  const streaming = job.status === 'streaming';
  return (
    <section className="ae-ai__summary" aria-labelledby={noteId}>
      <h3 id={noteId} className="ae-ai__heading">
        {t('Meeting summary', { ns: 'labels' })}
      </h3>
      {!consent && (
        <div className="ae-ai__notice" role="group" aria-label={t('Before the first summary', { ns: 'labels' })}>
          <p>{t('The captions (and the chat messages you include) are sent to {{provider}} through the Aedes server.', { ns: 'labels', vars: { provider: providerName } })}</p>
          {clavis && <p>{t('AI requests are not end-to-end encrypted: the room key does not protect this text.', { ns: 'labels' })}</p>}
        </div>
      )}
      <Switch checked={includeChat} onCheckedChange={setIncludeChat} label={t('Include the chat messages', { ns: 'labels' })} />
      <div className="ae-ai__actions">
        {streaming ? (
          <Button variant="danger" size="sm" onClick={cancelSummary}>
            {t('Stop', { ns: 'buttons' })}
          </Button>
        ) : (
          <Button
            variant="primary"
            size="sm"
            startIcon={<SparklesIcon size={14} />}
            disabled={left > 0}
            onClick={() => {
              if (!consent) aiStore.getState().grantConsent('summary');
              start();
            }}
          >
            {consent ? t('Summarize meeting', { ns: 'buttons' }) : t('Confirm and summarize', { ns: 'buttons' })}
          </Button>
        )}
      </div>
      {streaming && <p className="ae-ai__typing"><span className="ae-ai__caret" aria-hidden="true" />{t('The assistant is writing the summary…', { ns: 'labels' })}</p>}
      {job.text !== '' && <MessageBody text={job.text} headings />}
      {job.status === 'cancelled' && <p className="ae-ai__note">{t('Stopped', { ns: 'labels' })}</p>}
      {job.status === 'error' && (
        <p className="ae-ai__error" role="alert">
          {job.errorCode === 'api.payload_too_large' && job.maxInputChars !== undefined
            ? t('The meeting is too long to summarise (limit {{max}} characters)', { ns: 'labels', vars: { max: job.maxInputChars } })
            : failureText(i18n, job.errorCode ?? 'internal', left > 0 ? left : undefined)}
        </p>
      )}
      {notice !== null && (
        <p className="ae-ai__note" role="status">
          {notice}
        </p>
      )}
      {job.status === 'done' && job.text !== '' && (
        <div className="ae-ai__actions">
          <Button
            variant="ghost"
            size="sm"
            startIcon={<CopyIcon size={14} />}
            onClick={() => {
              void copyText(job.text).then((ok) => {
                if (ok) announce(t('Copied', { ns: 'labels' }));
              });
            }}
          >
            {t('Copy', { ns: 'buttons' })}
          </Button>
          <Button variant="ghost" size="sm" startIcon={<DownloadIcon size={14} />} onClick={download}>
            {t('Download .md', { ns: 'buttons' })}
          </Button>
          <Button variant="ghost" size="sm" startIcon={<SendIcon size={14} />} onClick={share}>
            {t('Share to chat', { ns: 'buttons' })}
          </Button>
        </div>
      )}
    </section>
  );
}

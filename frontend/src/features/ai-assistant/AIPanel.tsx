import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { aiStore, useAIStore, type AIStream, type AIThreadMessage } from '../../store/aiStore';
import { useRoomStore } from '../../store/roomStore';
import { announce } from '../../ui/announcer';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { SendIcon, SettingsIcon, SparklesIcon } from '../../ui/icons';
import { Switch } from '../../ui/Switch';
import { peerNameNow } from '../tabularium/chat/names';
import { useAIAccess } from './access';
import './ai.css';
import { AIMessageBubble } from './AIMessageBubble';
import { failureText } from './failureText';
import { AI_PROMPT_MAX, buildExcerpt, cancelAI, loadAIConfig, resolveTarget, shareToRoom } from './runner';
import { SummaryPanel } from './SummaryPanel';
import { useAIStream } from './useAIStream';

const AISettingsModal = lazy(() => import('./AISettingsModal').then((m) => ({ default: m.AISettingsModal })));

const codePoints = (s: string): number => Array.from(s).length;

interface Entry {
  key: string;
  at: number;
  render: () => React.ReactNode;
}

/**
 * The Assistant tab of the Tabularium ([03] 6.1): the thread (the participant's private questions and the answers the room shares), the
 * question box with the Private / Share-with-room choice, Stop, the summary and the gear that opens the settings. It reads `aiStore` and calls
 * the runner; it never touches `fetch` or the socket. The answer container is not a live region (no token-by-token speech): one polite
 * announcement says "AI answer ready" when an answer completes.
 */
export function AIPanel() {
  const i18n = useI18n();
  const { t } = i18n;
  const access = useAIAccess();
  const { ask, busy } = useAIStream();
  const config = useAIStore((s) => s.config);
  const providers = useAIStore((s) => s.providers);
  const thread = useAIStore((s) => s.thread);
  const streams = useAIStore((s) => s.streams);
  const mode = useAIStore((s) => s.mode);
  const consent = useAIStore((s) => s.consent);
  const source = useAIStore((s) => s.source);
  const selfId = useRoomStore((s) => s.selfPeerId);
  const role = useRoomStore((s) => s.role);
  const clavis = useRoomStore((s) => s.clavis.enabled);
  const [text, setText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'broadcast' | 'excerpts' | null>(null);
  const [excerpt, setExcerpt] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const gear = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    void loadAIConfig();
  }, []);

  // "AI answer ready": once per answer that completes while the panel is mounted
  // (the answers already there when the tab opens are not announced again: the first pass only records them)
  const announced = useRef<Set<string> | null>(null);
  useEffect(() => {
    const done = [...thread.filter((m) => m.role === 'assistant' && m.status === 'done').map((m) => m.id), ...Object.values(streams).filter((x) => x.status === 'done').map((x) => x.requestId)];
    const first = announced.current === null;
    const seen = (announced.current ??= new Set());
    for (const id of done) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!first) announce(t('AI answer ready', { ns: 'labels' }));
    }
  }, [thread, streams, t]);

  const target = resolveTarget();
  const providerName = typeof target === 'string' ? t('the AI provider', { ns: 'labels' }) : (target.providerName ?? t('your own endpoint', { ns: 'labels' }));
  const length = codePoints(text);
  const tooLong = length > AI_PROMPT_MAX;
  const canSend = text.trim() !== '' && !tooLong && !busy && config.loadState === 'ready';
  const broadcasting = mode === 'broadcast' && access.broadcast;

  const submit = (): void => {
    if (!canSend) return;
    const value = text;
    setNotice(null);
    setText('');
    void ask(value, { mode: broadcasting ? 'broadcast' : 'private', excerpt: broadcasting && excerpt }).then((out) => {
      if (out.ok) return;
      // a refusal before anything was sent gives the question back; a failed stream is already shown in its bubble
      if (out.shown === true) return;
      setText((cur) => (cur === '' ? value : cur));
      setNotice(failureText(i18n, out.code, out.retryAfterSeconds));
      area.current?.focus();
    });
  };
  const onSubmit = (event: SyntheticEvent): void => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  const toggleBroadcast = (on: boolean): void => {
    if (!on) {
      aiStore.getState().setMode('private');
      setConfirming(null);
      return;
    }
    if (consent.broadcast) aiStore.getState().setMode('broadcast');
    else setConfirming('broadcast');
  };
  const toggleExcerpt = (on: boolean): void => {
    if (!on) {
      setExcerpt(false);
      setConfirming(null);
      return;
    }
    if (consent.excerpts) setExcerpt(true);
    else setConfirming('excerpts');
  };
  const confirm = (): void => {
    if (confirming === 'broadcast') {
      aiStore.getState().grantConsent('broadcast');
      aiStore.getState().setMode('broadcast');
    } else if (confirming === 'excerpts') {
      aiStore.getState().grantConsent('excerpts');
      setExcerpt(true);
    }
    setConfirming(null);
  };

  const selfName = selfId === null ? null : peerNameNow(selfId);
  const share = (content: string, model: string | null | undefined): void => {
    const label = t('AI-generated answer ({{model}}), shared by {{name}}', { ns: 'labels', vars: { model: model ?? t('unknown model', { ns: 'labels' }), name: selfName ?? t('a participant', { ns: 'labels' }) } });
    void shareToRoom(`${label}\n\n${content}`).then((r) => {
      setNotice(r.ok ? t('Answer shared with the room', { ns: 'labels' }) : failureText(i18n, 'undelivered'));
    });
  };
  const canCancelRoom = (s: AIStream): boolean => s.requestedBy === selfId || role === 'host' || role === 'presenter';

  const entries: Entry[] = [];
  for (const m of thread) {
    entries.push({ key: m.id, at: m.createdAt, render: () => renderThreadMessage(m) });
  }
  for (const s of Object.values(streams)) {
    entries.push({ key: 'room:' + s.requestId, at: s.startedAt, render: () => renderStream(s) });
  }
  entries.sort((a, b) => a.at - b.at);

  function renderThreadMessage(m: AIThreadMessage): React.ReactNode {
    const provenance = m.role === 'assistant' ? [m.providerName ?? (m.source === 'custom' ? t('Custom endpoint', { ns: 'labels' }) : null), m.model].filter(Boolean).join(' · ') : undefined;
    return (
      <AIMessageBubble
        key={m.id}
        id={m.id}
        role={m.role}
        text={m.content}
        status={m.status}
        provenance={provenance}
        errorCode={m.errorCode}
        retryAfterSeconds={m.retryAfterSeconds}
        onShare={m.role === 'assistant' && m.status === 'done' ? () => { share(m.content, m.model); } : undefined}
      />
    );
  }
  function renderStream(s: AIStream): React.ReactNode {
    const author = s.requestedBy === selfId ? t('You', { ns: 'labels' }) : (s.requesterName ?? peerNameNow(s.requestedBy) ?? t('A participant', { ns: 'labels' }));
    const provenance = [s.providerName, s.model].filter(Boolean).join(' · ');
    return (
      <div key={'room:' + s.requestId} className="ae-ai__exchange">
        {s.prompt !== null && <AIMessageBubble id={s.requestId + ':q'} role="user" text={s.prompt} status="done" author={author} />}
        <AIMessageBubble id={s.requestId} role="assistant" text={s.text} status={s.status === 'error' ? 'error' : s.status} provenance={provenance} broadcast errorCode={s.errorCode} />
        {s.status === 'streaming' && canCancelRoom(s) && (
          <Button variant="danger" size="sm" onClick={() => { cancelAI(s.requestId); }}>
            {t('Stop', { ns: 'buttons' })}
          </Button>
        )}
      </div>
    );
  }

  const streamingPrivate = thread.find((m) => m.status === 'streaming');

  let body: React.ReactNode;
  if (config.loadState === 'idle' || config.loadState === 'loading') {
    body = (
      <div className="ae-ai__skeleton" aria-busy="true" aria-label={t('Loading the assistant', { ns: 'labels' })}>
        <span /><span /><span />
      </div>
    );
  } else if (config.loadState === 'error') {
    body = (
      <div className="ae-ai__empty" role="alert">
        <p>{i18n.translateError(config.errorCode ?? 'internal')}</p>
        <Button size="sm" onClick={() => { void loadAIConfig(true); }}>
          {t('Retry', { ns: 'buttons' })}
        </Button>
      </div>
    );
  } else if (!config.enabled) {
    body = <p className="ae-ai__empty">{t('AI features are disabled on this server', { ns: 'labels' })}</p>;
  } else if (source === 'server' && providers.length === 0) {
    body = <p className="ae-ai__empty">{t('No AI providers configured', { ns: 'labels' })}</p>;
  } else {
    body = (
      <>
        {!consent.firstUse && (
          <div className="ae-ai__notice" role="group" aria-label={t('How your question is used', { ns: 'labels' })}>
            <p>{t('Your question (and, if shared, recent messages) is sent to {{provider}} via the Aedes server.', { ns: 'labels', vars: { provider: providerName } })}</p>
            {clavis && <p>{t('AI requests are not end-to-end encrypted: the room key does not protect this text.', { ns: 'labels' })}</p>}
            {source === 'custom' && <p>{t('Your key is sent to the Aedes server with each request and forwarded to the endpoint you entered. The server does not store it.', { ns: 'labels' })}</p>}
            <Button size="sm" onClick={() => { aiStore.getState().grantConsent('firstUse'); }}>
              {t('Got it', { ns: 'buttons' })}
            </Button>
          </div>
        )}
        <div className="ae-ai__thread" role="log" aria-live="off" aria-label={t('Assistant conversation', { ns: 'labels' })} tabIndex={0}>
          {entries.length === 0 ? <p className="ae-ai__empty">{t('Ask the assistant here, or type @ai and a question in the chat.', { ns: 'labels' })}</p> : entries.map((e) => <div key={e.key}>{e.render()}</div>)}
        </div>
        {summaryOpen && access.summary && <SummaryPanel />}
      </>
    );
  }

  return (
    <section className="ae-ai" aria-label={t('Assistant', { ns: 'labels' })}>
      <div className="ae-ai__bar">
        <SparklesIcon size={16} className="ae-ai__icon" aria-hidden="true" />
        <span className="ae-ai__title">{providerName}</span>
        {access.summary && (
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={summaryOpen}
            onClick={() => {
              setSummaryOpen((v) => !v);
            }}
          >
            {t('Summary', { ns: 'buttons' })}
          </Button>
        )}
        <IconButton
          ref={gear}
          label={t('Assistant settings', { ns: 'buttons' })}
          icon={<SettingsIcon size={16} />}
          size="sm"
          onClick={() => {
            setSettingsOpen(true);
          }}
        />
      </div>
      {body}
      {config.loadState === 'ready' && config.enabled && access.chat && (
        <form className="ae-ai__composer" onSubmit={onSubmit}>
          {access.broadcast && (
            <div className="ae-ai__modes">
              <Switch checked={broadcasting} onCheckedChange={toggleBroadcast} label={t('Share the answer with the room', { ns: 'labels' })} />
              {broadcasting && <Switch checked={excerpt} onCheckedChange={toggleExcerpt} label={t('Include the latest chat messages as context', { ns: 'labels' })} />}
            </div>
          )}
          {confirming !== null && (
            <div className="ae-ai__notice" role="group" aria-label={t('Confirm', { ns: 'buttons' })}>
              <p>
                {confirming === 'broadcast'
                  ? t('Everyone in the room will see your question and the answer.', { ns: 'labels' })
                  : t('{{count}} recent messages will be shared with the AI provider.', { ns: 'labels', count: buildExcerpt().length })}
              </p>
              <div className="ae-ai__actions">
                <Button size="sm" variant="primary" onClick={confirm}>
                  {t('Confirm', { ns: 'buttons' })}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setConfirming(null);
                  }}
                >
                  {t('Cancel', { ns: 'buttons' })}
                </Button>
              </div>
            </div>
          )}
          <label htmlFor="ae-ai-input" className="ae-visually-hidden">
            {t('Question for the assistant', { ns: 'labels' })}
          </label>
          <textarea
            ref={area}
            id="ae-ai-input"
            className="ae-ai__input"
            rows={2}
            value={text}
            placeholder={t('Ask the assistant', { ns: 'labels' })}
            aria-invalid={tooLong || undefined}
            autoComplete="off"
            onChange={(e) => {
              setText(e.currentTarget.value);
            }}
            onKeyDown={onKeyDown}
          />
          <div className="ae-ai__composer-bar">
            <p className="ae-ai__note" data-kind={tooLong ? 'error' : undefined} role={notice !== null || tooLong ? 'alert' : 'status'}>
              {tooLong ? t('The question is too long', { ns: 'labels' }) : (notice ?? '')}
            </p>
            {streamingPrivate !== undefined && (
              <Button variant="danger" size="sm" onClick={() => { cancelAI(streamingPrivate.id); }}>
                {t('Stop', { ns: 'buttons' })}
              </Button>
            )}
            <Button type="submit" variant="primary" size="sm" startIcon={<SendIcon size={14} />} disabled={!canSend}>
              {t('Send', { ns: 'buttons' })}
            </Button>
          </div>
        </form>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <AISettingsModal
            onClose={() => {
              setSettingsOpen(false);
              gear.current?.focus();
            }}
          />
        </Suspense>
      )}
    </section>
  );
}

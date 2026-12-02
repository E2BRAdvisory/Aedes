import { useI18n } from '../../i18n/react';
import { useAIStore } from '../../store/aiStore';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { SparklesIcon } from '../../ui/icons';
import './ai.css';

/**
 * Limen: transparency chip. Shown while room data is on its way to an AI provider in a way the other participants should know about: a room
 * answer is streaming, a summary is being generated, or captions are transcribed by the server. Text `AI · <provider>`; with `#clavis` it adds
 * "outside E2EE". Neutral by design (`--text-secondary` on a `--border-strong` hairline): it is not a connection state and never uses the
 * colours of one.
 */
export function AILimenChip() {
  const { t } = useI18n();
  const streaming = useAIStore((s) => Object.values(s.streams).find((x) => x.status === 'streaming') ?? null);
  const summarising = useAIStore((s) => s.summaryJob.status === 'streaming');
  const providerNow = useAIStore((s) => s.providers.find((p) => p.id === (s.selected.providerId ?? s.config.defaultProviderId))?.name ?? null);
  const transcribing = useCollabStore((s) => s.captions.running && s.captions.engine === 'whisper');
  const clavis = useRoomStore((s) => s.clavis.enabled);
  if (streaming === null && !summarising && !transcribing) return null;
  const provider = streaming?.providerName ?? providerNow ?? t('AI provider', { ns: 'labels' });
  const text = t('AI · {{provider}}', { ns: 'labels', vars: { provider } });
  return (
    <span className="ae-ai__limen" role="status">
      <SparklesIcon size={12} aria-hidden="true" />
      <span>{text}</span>
      {clavis && <span className="ae-ai__limen-note">{t('outside E2EE', { ns: 'labels' })}</span>}
    </span>
  );
}

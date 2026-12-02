import { useEffect } from 'react';

import type { AIProviderInfo } from '../../core/events/EventBus';
import { useI18n } from '../../i18n/react';
import { useAIStore } from '../../store/aiStore';
import { ConnectionTester } from './ConnectionTester';
import { ModelSelect } from './ModelSelect';
import type { AIDraft } from './draft';
import { loadModels } from './runner';

export interface ServerProvidersTabProps {
  providers: readonly AIProviderInfo[];
  draft: AIDraft;
  onChange: (patch: Partial<AIDraft>) => void;
}

/** The server's providers as a radio list (the key never shows: only "managed by the server" or "no key needed") and the model of the chosen one. */
export function ServerProvidersTab({ providers, draft, onChange }: ServerProvidersTabProps) {
  const { t } = useI18n();
  const modelsByProvider = useAIStore((s) => s.modelsByProvider);
  const loadState = useAIStore((s) => s.config.loadState);
  const chosen = providers.find((p) => p.id === draft.providerId);

  // the model list of the chosen provider (cached 5 minutes by the server): asked when the choice changes
  useEffect(() => {
    if (chosen !== undefined) void loadModels(chosen.id);
  }, [chosen?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- only the id decides

  if (loadState === 'loading' || loadState === 'idle') {
    return (
      <div className="ae-ai__skeleton" aria-busy="true" aria-label={t('Loading the assistant', { ns: 'labels' })}>
        <span /><span /><span />
      </div>
    );
  }
  if (providers.length === 0) return <p className="ae-ai__empty">{t('No AI providers configured', { ns: 'labels' })}</p>;

  return (
    <div className="ae-ai__tab">
      <fieldset className="ae-ai__fieldset">
        <legend className="ae-ai__legend">{t('Provider', { ns: 'labels' })}</legend>
        {providers.map((p) => (
          <label key={p.id} className="ae-ai__provider" data-checked={p.id === draft.providerId ? '' : undefined}>
            <input
              type="radio"
              name="ae-ai-provider"
              value={p.id}
              checked={p.id === draft.providerId}
              onChange={() => {
                onChange({ providerId: p.id, model: p.defaultModel });
              }}
            />
            <span className="ae-ai__provider-name">{p.name}</span>
            <span className="ae-ai__chips">
              {(p.capabilities ?? []).map((c) => (
                <span key={c} className="ae-ai__chip">
                  {c}
                </span>
              ))}
            </span>
            <span className="ae-ai__note">{p.hasServerKey ? t('Key managed by the server', { ns: 'labels' }) : t('No key needed', { ns: 'labels' })}</span>
          </label>
        ))}
      </fieldset>
      {chosen !== undefined && (
        <>
          <ModelSelect
            label={t('Model', { ns: 'labels' })}
            value={draft.model}
            onChange={(model) => {
              onChange({ model });
            }}
            list={modelsByProvider[chosen.id]}
            fallback={chosen.models}
          />
          <ConnectionTester byok={null} provider={chosen.id} />
        </>
      )}
    </div>
  );
}

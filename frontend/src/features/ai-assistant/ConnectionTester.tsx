import { useEffect } from 'react';

import { useI18n } from '../../i18n/react';
import { useAIStore } from '../../store/aiStore';
import { Button } from '../../ui/Button';
import type { ByokCredentials } from './api';
import { currentKey } from './keyDraft';
import { isPrivateHost } from './privateHost';
import { cancelConnectionTest, runConnectionTest } from './runner';

export interface ConnectionTesterProps {
  /** The address typed in the modal (a custom endpoint), or null to test a server provider. The key is read from `keyDraft` at the click, never passed in. */
  byok: { baseUrl: string } | null;
  provider?: string | undefined;
  disabled?: boolean;
}

/** "Test connection & fetch models": the latency and the model count in JetBrains Mono, an error mapped to a sentence (never the raw server text). */
export function ConnectionTester({ byok, provider, disabled = false }: ConnectionTesterProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const test = useAIStore((s) => s.test);
  useEffect(
    () => () => {
      cancelConnectionTest(); // a closed modal leaves no request behind
    },
    [],
  );
  const testing = test.status === 'testing';
  const reasonText = (reasonCode: string | undefined): string | null => {
    // the server names the reason only when it resolved the address; a literal IP or `localhost` is refused with a bare "not allowed":
    // when the spelling of the typed address is a private one, say so
    const reason = (reasonCode === undefined || reasonCode === 'ip_literal') && byok !== null && isPrivateHost(byok.baseUrl) ? 'private_address' : reasonCode;
    switch (reason) {
      case 'private_address':
        return t('This address is on a private network and is blocked by the server', { ns: 'labels' });
      case 'port':
        return t('The server does not allow this port', { ns: 'labels' });
      case 'scheme':
        return t('The server does not allow this kind of address', { ns: 'labels' });
      case 'pattern':
        return t('The administrator limits which endpoints can be used, and this one is not among them', { ns: 'labels' });
      default:
        return null;
    }
  };
  return (
    <div className="ae-ai__tester">
      <Button
        size="sm"
        disabled={disabled}
        loading={testing}
        onClick={() => {
          const credentials: ByokCredentials | null = byok === null ? null : { baseUrl: byok.baseUrl, key: currentKey() };
          void runConnectionTest({ ...(provider !== undefined ? { provider } : {}), byok: credentials });
        }}
      >
        {testing ? t('Testing…', { ns: 'buttons' }) : t('Test connection & fetch models', { ns: 'buttons' })}
      </Button>
      <div className="ae-ai__result" role="status">
        {test.status === 'ok' && (
          <p className="ae-ai__status" data-tone="ok">
            <span className="ae-ai__dot" aria-hidden="true" />
            <span>{t('Connected', { ns: 'labels' })}</span>
            <span className="ae-ai__mono">{t('{{ms}} ms', { ns: 'labels', vars: { ms: Math.round(test.latencyMs ?? 0) } })}</span>
            <span className="ae-ai__mono">{t('{{count}} models', { ns: 'labels', count: test.models?.length ?? 0 })}</span>
          </p>
        )}
        {test.status === 'error' && (
          <p className="ae-ai__status" data-tone="error">
            <span className="ae-ai__dot" aria-hidden="true" />
            <span>{(test.errorCode === 'ai.byok_url_rejected' ? reasonText(test.reason) : null) ?? i18n.translateError(test.errorCode ?? 'internal')}</span>
          </p>
        )}
      </div>
    </div>
  );
}

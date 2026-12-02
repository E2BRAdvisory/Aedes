import { lazy, Suspense, useMemo } from 'react';

import { useI18n } from '../../i18n/react';
import { Spinner } from '../../ui/Spinner';
import type { TabulariumTabDef } from '../tabularium/Tabs';
import { useAIAccess } from './access';

// the panel, the settings, the summary and the REST client are one lazy chunk: nobody pays for them before opening the Assistant tab
const AIPanel = lazy(() => import('./AIPanel').then((m) => ({ default: m.AIPanel })));

/** The Assistant tab of the Tabularium (D-04), or none while the server, the room policy or the operator's flags switch the assistant off. */
export function useAITabulariumTabs(): readonly TabulariumTabDef[] {
  const { t } = useI18n();
  const access = useAIAccess();
  const label = t('Assistant', { ns: 'labels' });
  const offered = access.chat || access.summary;
  return useMemo(
    () =>
      offered
        ? [
            {
              id: 'assistant',
              label,
              panel: (
                <Suspense fallback={<Spinner />}>
                  <AIPanel />
                </Suspense>
              ),
            },
          ]
        : [],
    [offered, label],
  );
}

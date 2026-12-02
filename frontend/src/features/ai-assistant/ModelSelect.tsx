import { useId } from 'react';

import { useI18n } from '../../i18n/react';
import type { ModelList } from '../../store/aiStore';

export interface ModelSelectProps {
  value: string;
  onChange: (model: string) => void;
  /** The models known for the source; may be empty (a custom endpoint that was not tested yet). */
  list: ModelList | undefined;
  /** Models of a static provider list: used while nothing was discovered. */
  fallback?: readonly string[];
  label: string;
  /** A custom endpoint may name a model that its `/models` does not list: free text is accepted. */
  allowFree?: boolean;
}

/**
 * Model combobox with search: a native text input bound to a `<datalist>` (role combobox, type-ahead filtering, keyboard and mobile pickers
 * for free). The badge says where the list comes from (`static` = the operator's config, `discovered` = the provider's `/models`); a list
 * the server served stale says so.
 */
export function ModelSelect({ value, onChange, list, fallback = [], label, allowFree = false }: ModelSelectProps) {
  const { t } = useI18n();
  const listId = useId();
  const noteId = useId();
  const models = list?.models.length ? list.models : fallback;
  const unknown = value !== '' && models.length > 0 && !models.includes(value);
  return (
    <div className="ae-ai__field">
      <div className="ae-ai__labelrow">
        <label className="ae-ai__label" htmlFor={listId + '-input'}>
          {label}
        </label>
        {list !== undefined && (
          <span className="ae-ai__badge" title={list.stale ? t('The list is cached and may be out of date', { ns: 'labels' }) : undefined}>
            {list.source === 'upstream'
              ? list.stale ? t('discovered · cached', { ns: 'labels' }) : t('discovered', { ns: 'labels' })
              : list.stale ? t('static · cached', { ns: 'labels' }) : t('static', { ns: 'labels' })}
          </span>
        )}
      </div>
      <input
        id={listId + '-input'}
        className="ae-ai__input ae-ai__input--mono"
        list={listId}
        value={value}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={unknown && !allowFree ? noteId : undefined}
        aria-invalid={unknown && !allowFree ? true : undefined}
        onChange={(e) => {
          onChange(e.currentTarget.value);
        }}
      />
      <datalist id={listId}>
        {models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      {unknown && !allowFree && (
        <p id={noteId} className="ae-ai__note" data-kind="error">
          {t('This model is not in the list of the provider', { ns: 'labels' })}
        </p>
      )}
    </div>
  );
}

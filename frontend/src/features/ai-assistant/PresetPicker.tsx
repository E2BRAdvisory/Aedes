import { useI18n } from '../../i18n/react';
import { PRESETS, presetById, type PresetId } from './presets';

export interface PresetPickerProps {
  value: PresetId | null;
  onPick: (id: PresetId) => void;
}

/** The presets as one radio group (arrow keys move and select, one tab stop): picking one fills the URL and shows its hint. */
export function PresetPicker({ value, onPick }: PresetPickerProps) {
  const { t } = useI18n();
  const noteOf = (id: PresetId): string => {
    switch (id) {
      case 'ollama':
        return t('Needs byok.allow_http and private networks allowed on the server, or ask the admin to add it as a server provider.', { ns: 'labels' });
      case 'vllm':
        return t('Same network note as Ollama. Use the key set with --api-key, if any.', { ns: 'labels' });
      case 'lmstudio':
        return t('Turn on "Serve on local network" in LM Studio.', { ns: 'labels' });
      case 'litellm':
        return t('Model names are LiteLLM aliases. Use a LiteLLM virtual key.', { ns: 'labels' });
      case 'openrouter':
        return t('Model ids look like vendor/model.', { ns: 'labels' });
      case 'openai':
        return t('Reasoning models ignore the temperature.', { ns: 'labels' });
      case 'groq':
        return t('Very low latency; strict rate limits.', { ns: 'labels' });
      case 'together':
      case 'mistral':
        return t('Use the API key of your account.', { ns: 'labels' });
      case 'custom':
        return t('Any OpenAI-compatible /v1 root.', { ns: 'labels' });
    }
  };
  const current = presetById(value);
  return (
    <div className="ae-ai__field">
      <span className="ae-ai__label" id="ae-ai-presets">
        {t('Preset', { ns: 'labels' })}
      </span>
      <div className="ae-ai__presets" role="radiogroup" aria-labelledby="ae-ai-presets">
        {PRESETS.map((p) => (
          <label key={p.id} className="ae-ai__preset" data-checked={p.id === value ? '' : undefined}>
            <input
              type="radio"
              name="ae-ai-preset"
              value={p.id}
              checked={p.id === value}
              onChange={() => {
                onPick(p.id);
              }}
            />
            <span>{p.id === 'custom' ? t('Custom URL', { ns: 'labels' }) : p.label}</span>
          </label>
        ))}
      </div>
      {current !== undefined && <p className="ae-ai__note">{noteOf(current.id)}</p>}
    </div>
  );
}

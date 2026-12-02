import { useId } from 'react';

import { useI18n } from '../../i18n/react';
import type { GenParams } from '../../store/aiStore';
import { Slider } from '../../ui/Slider';

export interface GenerationParamsProps {
  value: GenParams;
  onChange: (patch: Partial<GenParams>) => void;
  /** Upper bound of max tokens (the protocol's 8192 unless the provider caps lower). */
  maxTokensCap?: number;
}

interface RowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  valueText: (v: number) => string;
  onChange: (v: number) => void;
}

/** A slider with its numeric twin: both edit the same value, and the slider says it in words (`aria-valuetext`). */
function Row({ label, value, min, max, step, valueText, onChange }: RowProps) {
  const id = useId();
  return (
    <div className="ae-ai__param">
      <label className="ae-ai__label" htmlFor={id}>
        {label}
      </label>
      <Slider id={id} value={value} min={min} max={max} step={step} onValueChange={onChange} valueText={valueText} />
      <input
        className="ae-ai__input ae-ai__input--mono ae-ai__input--number"
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(e) => {
          const n = e.currentTarget.valueAsNumber;
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
        }}
      />
    </div>
  );
}

export function GenerationParams({ value, onChange, maxTokensCap = 8192 }: GenerationParamsProps) {
  const { t } = useI18n();
  const temperatureText = (v: number): string => {
    const value = v.toFixed(1);
    if (v <= 0.3) return t('Temperature {{value}}, precise', { ns: 'labels', vars: { value } });
    return v <= 1 ? t('Temperature {{value}}, balanced', { ns: 'labels', vars: { value } }) : t('Temperature {{value}}, creative', { ns: 'labels', vars: { value } });
  };
  return (
    <fieldset className="ae-ai__fieldset">
      <legend className="ae-ai__legend">{t('Generation', { ns: 'labels' })}</legend>
      <Row
        label={t('Temperature', { ns: 'labels' })}
        value={value.temperature}
        min={0}
        max={2}
        step={0.1}
        valueText={temperatureText}
        onChange={(v) => {
          onChange({ temperature: Math.round(v * 10) / 10 });
        }}
      />
      <Row
        label={t('Top P', { ns: 'labels' })}
        value={value.topP}
        min={0}
        max={1}
        step={0.05}
        valueText={(v) => t('Top P {{value}}', { ns: 'labels', vars: { value: v.toFixed(2) } })}
        onChange={(v) => {
          onChange({ topP: Math.round(v * 100) / 100 });
        }}
      />
      <Row
        label={t('Max tokens', { ns: 'labels' })}
        value={value.maxTokens}
        min={16}
        max={maxTokensCap}
        step={16}
        valueText={(v) => t('{{count}} tokens at most', { ns: 'labels', count: v })}
        onChange={(v) => {
          onChange({ maxTokens: Math.round(v) });
        }}
      />
    </fieldset>
  );
}

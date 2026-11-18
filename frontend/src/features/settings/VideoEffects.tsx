import { useId, useRef, useState, useSyncExternalStore } from 'react';

import { getEffects, type EffectsApi, type EffectsState } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui';
import './VideoEffects.css';

export interface VideoEffectsProps {
  /** Facade of the background effect; the registered one by default (inert until the media wiring runs). */
  effects?: EffectsApi;
  /** Compact layout (prejoin preview). */
  compact?: boolean;
}

type Mode = EffectsState['mode'];

/** Hook over the observable state of the effects facade. */
export function useEffectsState(effects: EffectsApi): EffectsState {
  return useSyncExternalStore(effects.subscribe, effects.getState, effects.getState);
}

/**
 * Video effects: off / blur / image, the presets grid and the user's own images. Everything is a native radio so that the
 * keyboard (arrows, Space) and assistive technology work without custom roles. Image names are shown as text only.
 */
export function VideoEffects({ effects: given, compact = false }: VideoEffectsProps) {
  const effects = given ?? getEffects();
  const state = useEffectsState(effects);
  const { t } = useI18n();
  const uid = useId();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const presetLabel = (id: string): string => {
    switch (id) {
      case 'preset:slate':
        return t('Slate', { ns: 'labels' });
      case 'preset:obsidian':
        return t('Obsidian green', { ns: 'labels' });
      case 'preset:ochre':
        return t('Ochre', { ns: 'labels' });
      case 'preset:terracotta':
        return t('Terracotta', { ns: 'labels' });
      case 'preset:travertine':
        return t('Travertine', { ns: 'labels' });
      case 'preset:lattice':
        return t('Lattice', { ns: 'labels' });
      default:
        return id;
    }
  };

  const modes: { value: Mode; label: string }[] = [
    { value: 'off', label: t('No effect', { ns: 'labels' }) },
    { value: 'blur', label: t('Blur background', { ns: 'labels' }) },
    { value: 'image', label: t('Image background', { ns: 'labels' }) },
  ];

  const pickMode = (mode: Mode): void => {
    if (mode === 'image') {
      const first = state.imageId ?? effects.listPresets()[0] ?? null;
      void effects.setVirtualBackground('image', first);
    } else {
      void effects.setVirtualBackground(mode);
    }
  };

  const uploadErrorText = (code: string): string => {
    if (code === 'quota' || code === 'limit') return t('There is no room to save another background image.', { ns: 'labels' });
    if (code === 'storage') return t('Background images cannot be saved in this browser.', { ns: 'labels' });
    return t('This image cannot be used: choose a PNG, JPEG or WebP picture that is not too large.', { ns: 'labels' });
  };

  const statusText = state.holdingVideo
    ? t('Preparing the effect: your video is not sent yet.', { ns: 'labels' })
    : state.status === 'loading' ? t('Starting the effect…', { ns: 'labels' }) : state.status === 'active' ? t('Effect active', { ns: 'labels' }) : '';
  const imageActive = (id: string): boolean => state.mode === 'image' && state.imageId === id;

  return (
    <section className="fx" data-compact={compact ? 'true' : undefined} aria-busy={state.busy || state.status === 'loading'}>
      <fieldset className="fx__group">
        <legend className="fx__legend">{t('Background effect', { ns: 'labels' })}</legend>
        <div className="fx__modes">
          {modes.map((m) => (
            <label key={m.value} className="fx__mode">
              <input type="radio" name={`${uid}-mode`} value={m.value} checked={state.mode === m.value} onChange={() => { pickMode(m.value); }} />
              <span className="fx__mode-label">{m.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="fx__group">
        <legend className="fx__legend">{t('Backgrounds', { ns: 'labels' })}</legend>
        <div className="fx__grid">
          {effects.listPresets().map((id) => (
            <label key={id} className="fx__tile" data-active={imageActive(id) ? 'true' : undefined}>
              <input type="radio" name={`${uid}-image`} value={id} checked={imageActive(id)} onChange={() => { void effects.setVirtualBackground('image', id); }} />
              <span className="fx__swatch" data-preset={id.slice('preset:'.length)} aria-hidden="true" />
              <span className="fx__name">{presetLabel(id)}</span>
            </label>
          ))}
          {state.images.map((img) => (
            <div key={img.id} className="fx__tile fx__tile--custom" data-active={imageActive(img.id) ? 'true' : undefined}>
              <label className="fx__pick">
                <input type="radio" name={`${uid}-image`} value={img.id} checked={imageActive(img.id)} onChange={() => { void effects.setVirtualBackground('image', img.id); }} />
                <span className="fx__swatch" data-preset="custom" aria-hidden="true" />
                <span className="fx__name">{img.name}</span>
              </label>
              <button
                type="button"
                className="fx__remove"
                aria-label={t('Remove {{name}}', { ns: 'buttons', vars: { name: img.name } })}
                onClick={() => { void effects.deleteCustomImage(img.id); }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          ))}
        </div>
        <div className="fx__upload">
          <input
            ref={fileRef}
            className="fx__file"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            tabIndex={-1}
            aria-label={t('Choose an image file', { ns: 'labels' })}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file === undefined) return;
              setUploadError(null);
              void effects.saveCustomImage(file).then((r) => {
                if (r.ok) return effects.setVirtualBackground('image', r.id);
                // announced inline (role="alert") in addition to the media.notice toast
                setUploadError(uploadErrorText(r.code));
                return undefined;
              });
            }}
          />
          <Button
            size="sm"
            loading={state.busy}
            onClick={() => {
              fileRef.current?.click();
            }}
          >
            {t('Upload an image', { ns: 'buttons' })}
          </Button>
          {uploadError === null ? null : (
            <p className="fx__error" role="alert">
              {uploadError}
            </p>
          )}
          <p className="fx__hint">{t('The image stays in this browser and is never sent to anyone.', { ns: 'labels' })}</p>
        </div>
      </fieldset>

      <p className="fx__status" role="status" aria-live="polite">
        {statusText}
      </p>
    </section>
  );
}

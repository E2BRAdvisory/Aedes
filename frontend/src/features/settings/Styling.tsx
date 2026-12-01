import { useId, useState } from 'react';

import { useButtonFlag } from '../../app/features';
import { selectedTheme, useThemeCatalog, type ThemePreset, type ThemeSelection } from '../../app/themes';
import { useI18n, type UseI18n } from '../../i18n/react';
import { settingsStore, useSettingsStore } from '../../store/settingsStore';
import { Button } from '../../ui/Button';
import { BASE_PALETTES, accentTheme, type AccentProblem, type ThemeBase, type TokenMap } from '../../ui/themeTokens';
import './Styling.css';

type Choice = ThemeSelection;

const choiceKey = (c: Choice): string => (c.kind === 'preset' ? `preset:${c.name}` : c.kind);

/** The colours a card previews: the palette of the base with the theme's own tokens on top (dynamic data, passed as custom properties). */
function swatchVars(base: ThemeBase, overrides: TokenMap): Record<string, string> {
  const palette = { ...BASE_PALETTES[base], ...overrides };
  return {
    '--sty-canvas': palette['--bg-canvas'],
    '--sty-surface': palette['--bg-surface'],
    '--sty-text': palette['--text-primary'],
    '--sty-accent': palette['--accent-primary'],
  };
}

function problemText(t: UseI18n['t'], problem: AccentProblem): string {
  return problem === 'format'
    ? t('Write a colour as # and three or six letters or digits, like #4fb39a.', { ns: 'labels' })
    : t('This colour is too close to the background to be read. Try a lighter one.', { ns: 'labels' });
}

export interface StylingProps {
  /** Hex colour the picker starts from when no custom accent is saved yet. */
  startAccent?: string;
}

/**
 * Theme settings: the dark and light themes of the brand, the presets the server offers (`GET /themes`) and a custom one made of a single accent
 * colour. A theme only changes the colours of the tokens (never the meaning colours: Terracotta for errors, Ocra for relay) and has to pass the
 * contrast check: the server's presets that fail it are not listed, and a custom accent that fails is refused with the reason. Everything is a
 * native radio or input. Preset names come from the operator and are shown as text.
 */
export function Styling({ startAccent = '#4fb39a' }: StylingProps) {
  const { t } = useI18n();
  const uid = useId();
  const allowed = useButtonFlag('settings', 'styling');
  const catalog = useThemeCatalog();
  const theme = useSettingsStore((s) => s.theme);
  const themePreset = useSettingsStore((s) => s.themePreset);
  const chosen = useSettingsStore((s) => s.themeChosen);
  const accent = useSettingsStore((s) => s.customAccent);
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<AccentProblem | null>(null);

  if (!allowed) return null;

  // what the page shows now: the same rule as resolveTheme
  const current: Choice = selectedTheme({ theme, themePreset, customAccent: accent, themeChosen: chosen }, catalog);

  const pick = (choice: Choice): void => {
    const s = settingsStore.getState();
    s.set('themeChosen', true);
    switch (choice.kind) {
      case 'dark':
      case 'light':
      case 'custom':
        s.set('theme', choice.kind);
        break;
      case 'preset':
        s.set('themePreset', choice.name);
        s.set('theme', 'preset');
        break;
    }
    setProblem(null);
  };

  /** Checks a colour and, when it passes, makes it the custom theme. The text field commits on Enter and on leaving the field (a half-typed #1f2 is a valid colour too), the picker on every change. */
  const commitAccent = (value: string): void => {
    const result = accentTheme(value);
    if (!result.ok) {
      setDraft(value);
      setProblem(result.problem);
      return;
    }
    setDraft(null);
    setProblem(null);
    const s = settingsStore.getState();
    s.set('customAccent', value.trim());
    s.set('themeChosen', true);
    s.set('theme', 'custom');
  };

  const reset = (): void => {
    const s = settingsStore.getState();
    s.set('theme', 'dark');
    s.set('themePreset', null);
    s.set('themeChosen', false);
    setDraft(null);
    setProblem(null);
  };

  const name = `${uid}-theme`;
  const card = (choice: Choice, label: string, vars: Record<string, string>) => {
    const active = choiceKey(choice) === choiceKey(current);
    return (
      <label key={choiceKey(choice)} className="sty__card" data-active={active ? 'true' : undefined}>
        <input
          type="radio"
          name={name}
          checked={active}
          onChange={() => {
            pick(choice);
          }}
        />
        <span className="sty__swatch" aria-hidden="true" style={vars}>
          <span className="sty__swatch-surface" />
          <span className="sty__swatch-text" />
          <span className="sty__swatch-accent" />
        </span>
        <span className="sty__name">{label}</span>
      </label>
    );
  };

  const shownAccent = draft ?? accent ?? startAccent;
  const customVars = (() => {
    const result = accentTheme(shownAccent);
    return swatchVars('dark', result.ok ? result.overrides : {});
  })();
  const errorId = `${uid}-accent-error`;
  const hintId = `${uid}-accent-hint`;

  return (
    <section className="sty" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="sty__title">
        {t('Theme', { ns: 'labels' })}
      </h2>
      <p className="sty__hint">{t('Colours of the whole app. Terracotta for errors and ochre for relayed connections do not change.', { ns: 'labels' })}</p>

      <fieldset className="sty__group">
        <legend className="sty__legend">{t('Choose a theme', { ns: 'labels' })}</legend>
        <div className="sty__grid">
          {card({ kind: 'dark' }, t('Dark', { ns: 'labels' }), swatchVars('dark', {}))}
          {card({ kind: 'light' }, t('Light', { ns: 'labels' }), swatchVars('light', {}))}
          {catalog.presets.map((p: ThemePreset) => card({ kind: 'preset', name: p.name }, p.name, swatchVars(p.base, p.overrides)))}
          {card({ kind: 'custom' }, t('Custom', { ns: 'labels' }), customVars)}
        </div>
        {catalog.hidden > 0 && (
          <p className="sty__hint">{t('Themes of this server that are not listed because their colours are hard to read: {{count}}', { ns: 'labels', vars: { count: catalog.hidden } })}</p>
        )}
      </fieldset>

      <div className="sty__custom">
        <label className="sty__field" htmlFor={`${uid}-accent`}>
          {t('Accent colour', { ns: 'labels' })}
        </label>
        <div className="sty__inputs">
          <input
            className="sty__picker"
            type="color"
            aria-label={t('Pick the accent colour', { ns: 'labels' })}
            value={accentTheme(shownAccent).ok && shownAccent.length === 7 ? shownAccent : startAccent}
            onChange={(event) => {
              commitAccent(event.currentTarget.value);
            }}
          />
          <input
            id={`${uid}-accent`}
            className="sty__text"
            type="text"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={7}
            value={shownAccent}
            aria-invalid={problem !== null}
            aria-describedby={problem === null ? hintId : `${hintId} ${errorId}`}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setProblem(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              commitAccent(event.currentTarget.value);
            }}
            onBlur={(event) => {
              if (draft !== null) commitAccent(event.currentTarget.value);
            }}
          />
        </div>
        <p id={hintId} className="sty__hint">
          {t('Press Enter to apply a colour you typed.', { ns: 'labels' })}
        </p>
        {problem !== null && (
          <p id={errorId} className="sty__error" role="alert">
            {problemText(t, problem)}
          </p>
        )}
      </div>

      <div className="sty__actions">
        <Button variant="ghost" size="sm" onClick={reset}>
          {t('Back to the default theme', { ns: 'buttons' })}
        </Button>
      </div>
    </section>
  );
}

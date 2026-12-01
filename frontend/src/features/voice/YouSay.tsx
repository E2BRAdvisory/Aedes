import { useCollabStore } from '../../store/collabStore';
import { getVoice, type VoiceBannerTone } from '../../app/services';
import { useI18n, type UseI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import './voice.css';
import { voiceErrorText } from './errors';

type Translate = UseI18n['t'];

function noteOf(t: Translate, tone: VoiceBannerTone): string | null {
  if (tone === 'unavailable') return t('Not available here', { ns: 'toasts' });
  if (tone === 'failed') return t('Could not do that', { ns: 'toasts' });
  return null;
}

/**
 * The "You say" banner: what the recogniser heard when it was a command, for 2.8 s, with a word when it could not be done. The live
 * region is always there (a region that appears with its text is announced unreliably); the question of leaving is a dialog of its own
 * and an error stays, as an alert with a button, until it is dismissed. The words are the user's own speech as text, never markup.
 */
export function YouSay() {
  const i18n = useI18n();
  const { t } = i18n;
  const banner = useCollabStore((s) => s.voice.banner);
  const shown = banner !== null && banner.tone !== 'ask' && banner.tone !== 'error' ? banner : null;
  const note = shown === null ? null : noteOf(t, shown.tone);
  return (
    <>
      <div className="ae-voice-say" role="status" aria-live="polite" data-testid="voice-say">
        {shown !== null && (
          <p key={shown.seq} className="ae-voice-say__pill" data-tone={shown.tone}>
            <span className="ae-voice-say__heard">{t('You say: “{{text}}”', { ns: 'toasts', vars: { text: shown.text } })}</span>
            {note !== null && <span className="ae-voice-say__note">{note}</span>}
          </p>
        )}
      </div>
      {banner?.tone === 'error' && (
        <div className="ae-voice-error" role="alert" data-testid="voice-error">
          <p className="ae-voice-error__text">{t('Voice commands stopped: {{reason}}', { ns: 'toasts', vars: { reason: voiceErrorText(i18n, banner.text, banner.detail) } })}</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              getVoice().dismissBanner();
            }}
          >
            {t('Dismiss', { ns: 'buttons' })}
          </Button>
        </div>
      )}
    </>
  );
}

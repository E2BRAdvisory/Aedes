import { useEffect, useId, useRef, useState } from 'react';

import { getChatExtras } from '../../../app/services';
import { useI18n } from '../../../i18n/react';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { useRoomStore } from '../../../store/roomStore';
import { Button } from '../../../ui/Button';
import { Select } from '../../../ui/Select';
import { Spinner } from '../../../ui/Spinner';
import { LanguagesIcon } from '../../../ui/icons';
import { reportExtra, useTranslationAvailable } from './extrasState';

interface Catalogue {
  languages: { code: string; name: string }[];
  maxChars: number;
}

/** The catalogue of the server (`features.translation`), as the welcome announced it. */
function useCatalogue(): Catalogue {
  const translation = useRoomStore((s) => s.serverInfo?.features.translation);
  return { languages: translation?.languages ?? [], maxChars: translation?.maxChars ?? 0 };
}

function useTranslator(onDone: (text: string, language: string) => void) {
  const { t } = useI18n();
  const { languages, maxChars } = useCatalogue();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = async (text: string, code: string): Promise<void> => {
    if (maxChars > 0 && Array.from(text).length > maxChars) {
      reportExtra({ ok: false, reason: 'failed', code: null }, 'translate', t);
      return;
    }
    setBusy(true);
    const outcome = await getChatExtras().translate(text, code);
    if (alive.current) setBusy(false);
    if (reportExtra(outcome, 'translate', t) && alive.current) onDone(outcome.value, code);
  };
  return { languages, busy, run };
}

const nameOf = (languages: { code: string; name: string }[], code: string): string => languages.find((l) => l.code === code)?.name ?? code;

/**
 * "Translate" under a message of somebody else: choose a language, the server translates the text (`translate.request`) and the
 * translation appears under the message, as plain text, with a way back to the original. Absent when translation is off.
 */
export function MessageTranslate({ message }: { message: ChatMessage }) {
  const { t } = useI18n();
  const available = useTranslationAvailable();
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState('');
  const [shown, setShown] = useState(true);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { languages, busy, run } = useTranslator((text, code) => {
    chatStore.getState().setTranslation(message.id, text);
    setLanguage(code);
    setShown(true);
    setOpen(false);
    toggle.current?.focus();
  });
  if (!available || message.deleted || message.kind === 'gif' || languages.length === 0) return null;
  const translated = message.translated;
  return (
    <div className="ae-chat__translate">
      {translated !== undefined && shown && (
        <p className="ae-chat__translated" dir="auto" lang={language === '' ? undefined : language}>
          <span className="ae-chat__translated-label">
            {language === '' ? t('Translation', { ns: 'labels' }) : t('Translated to {{language}}', { ns: 'labels', vars: { language: nameOf(languages, language) } })}
          </span>
          {translated}
        </p>
      )}
      <div className="ae-chat__translate-bar">
        <Button
          ref={toggle}
          variant="ghost"
          size="sm"
          startIcon={<LanguagesIcon size={14} />}
          aria-label={t('Translate this message', { ns: 'labels' })}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => {
            setOpen((v) => !v);
          }}
        >
          {t('Translate', { ns: 'buttons' })}
        </Button>
        {translated !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setShown((v) => !v);
            }}
          >
            {shown ? t('Show original', { ns: 'buttons' }) : t('Show translation', { ns: 'buttons' })}
          </Button>
        )}
      </div>
      {open && (
        <div id={panelId} className="ae-chat__translate-pick" onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
            toggle.current?.focus();
          }
        }}>
          <Select
            value=""
            onValueChange={(code) => void run(message.text, code)}
            options={languages.map((l) => ({ value: l.code, label: l.name }))}
            label={t('Translate this message to', { ns: 'labels' })}
            placeholder={t('Choose a language', { ns: 'labels' })}
            disabled={busy}
          />
          {busy && <Spinner label={t('Translating', { ns: 'labels' })} />}
        </div>
      )}
    </div>
  );
}

export interface ComposerTranslateProps {
  /** The text in the box now. */
  text: string;
  /** The translation replaces the text in the box (the person reads it and sends it, or not). */
  onTranslated: (text: string) => void;
  disabled?: boolean;
}

/** "Translate before sending": the text of the message box goes to the server and comes back in the chosen language, in the box. */
export function ComposerTranslate({ text, onTranslated, disabled }: ComposerTranslateProps) {
  const { t } = useI18n();
  const available = useTranslationAvailable();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { languages, busy, run } = useTranslator((out) => {
    onTranslated(out);
    setOpen(false);
  });
  if (!available || languages.length === 0) return null;
  return (
    <>
      <Button
        ref={toggle}
        variant="ghost"
        size="sm"
        startIcon={<LanguagesIcon size={14} />}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t('Translate your message', { ns: 'labels' })}
        disabled={disabled === true || text.trim() === ''}
        onClick={() => {
          setOpen((v) => !v);
        }}
      >
        {t('Translate', { ns: 'buttons' })}
      </Button>
      {open && (
        <span id={panelId} className="ae-chat__translate-pick" onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
            toggle.current?.focus();
          }
        }}>
          <Select
            value=""
            onValueChange={(code) => void run(text, code)}
            options={languages.map((l) => ({ value: l.code, label: l.name }))}
            label={t('Translate your message to', { ns: 'labels' })}
            placeholder={t('Choose a language', { ns: 'labels' })}
            disabled={busy}
          />
          {busy && <Spinner label={t('Translating', { ns: 'labels' })} />}
        </span>
      )}
    </>
  );
}

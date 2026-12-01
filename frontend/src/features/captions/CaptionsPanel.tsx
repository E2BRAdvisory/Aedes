import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { getCaptions, saveCaptionsFile } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore, collabStore, type CaptionLine } from '../../store/collabStore';
import { usePeersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Select } from '../../ui/Select';
import { Tooltip } from '../../ui/Tooltip';
import { CaptionsIcon, DownloadIcon, MaximizeIcon, MinimizeIcon, PinIcon, TrashIcon } from '../../ui/icons';
import './captions.css';
import { refusalText } from './errors';
import { COMPACT_LINES, captionFileName, transcriptOf } from './transcript';

const setUi = (patch: { pinned?: boolean; maximized?: boolean }): void => {
  collabStore.getState().setCaptionsState(patch);
};

interface BoxButtonProps {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  pressed?: boolean;
  tone?: 'neutral' | 'active';
  disabled?: boolean;
}

/** A small icon button of the caption box with its tooltip (a disabled button gets the tooltip on a wrapper: it receives no pointer events). */
function BoxButton({ label, icon, onClick, pressed, tone = 'neutral', disabled = false }: BoxButtonProps) {
  return (
    <Tooltip content={label}>
      <span className="ae-captions__btn">
        <IconButton size="sm" label={label} icon={icon} tone={tone} disabled={disabled} onClick={onClick} {...(pressed === undefined ? {} : { pressed })} />
      </span>
    </Tooltip>
  );
}

const isPresenterRole = (role: string | null): boolean => role === 'host' || role === 'presenter';

/**
 * The caption box (Spatium): the live transcript of the room with the controls to pin, maximise, save and clean it.
 *
 * It shows while the room is captioned, while the local capture runs (or has failed: the state says why) and while there is a
 * transcript left to save, so ending the captions never takes the text away before the user has had the chance to save it.
 * Unpinned it floats over the bottom of the grid; pinned it takes its own row under the grid; maximised it covers the Spatium
 * (Escape goes back). Names and texts come from other participants: they are rendered as text only. Only FINAL lines are in
 * the live region, so a screen reader is not read every interim revision.
 */
export function CaptionsPanel() {
  const i18n = useI18n();
  const { t, language } = i18n;
  const c = useCollabStore((s) => s.captions);
  const peers = usePeersStore((s) => s.peers);
  const selfId = useRoomStore((s) => s.selfPeerId);
  const roomId = useRoomStore((s) => s.roomId);
  const role = useRoomStore((s) => s.role);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const log = useRef<HTMLUListElement>(null);
  const stick = useRef(true);

  const visible = c.running || c.capture !== 'off' || c.lines.length > 0;
  const captioning = c.capture === 'listening' || c.capture === 'paused';
  const shown = c.maximized ? c.lines : c.lines.slice(-COMPACT_LINES);

  const nameOf = useCallback(
    (line: CaptionLine): string => {
      if (selfId !== null && line.peerId === selfId) return t('You', { ns: 'labels' });
      return peers.get(line.peerId)?.name ?? line.name ?? t('Participant', { ns: 'labels' });
    },
    [peers, selfId, t],
  );

  // keep the newest line in view, unless the reader has scrolled up
  useLayoutEffect(() => {
    const el = log.current;
    if (el !== null && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown, c.maximized]);

  const languages = useMemo(() => getCaptions().languages(language), [language]);
  const options = useMemo(() => {
    const own = c.captureLang;
    const base = languages.map((l) => ({ value: l.tag, label: l.label }));
    // a request can carry a well-formed tag that the catalogue does not list: it must still be what the select shows
    return own !== null && !base.some((o) => o.value === own) ? [{ value: own, label: own }, ...base] : base;
  }, [languages, c.captureLang]);

  if (!visible) return null;

  // a long utterance is cut into several lines of the same author, instant and kind: the key counts the repeats
  const seenKeys = new Map<string, number>();
  const keys = shown.map((line) => {
    const base = `${line.peerId}|${String(line.at)}|${line.final ? 'f' : 'i'}`;
    const n = seenKeys.get(base) ?? 0;
    seenKeys.set(base, n + 1);
    return `${base}|${String(n)}`;
  });
  const hasFinal = c.lines.some((l) => l.final);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && c.maximized) {
      event.stopPropagation();
      setUi({ maximized: false });
    }
  };
  const save = (): void => {
    const now = new Date();
    const header = t('Live captions of {{room}}, saved {{date}}', { ns: 'labels', vars: { room: roomId ?? '', date: now.toISOString() } });
    saveCaptionsFile(transcriptOf(c.lines, nameOf, header), captionFileName(roomId, now));
  };
  const stopAll = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const result = await getCaptions().stopForEveryone();
    setBusy(false);
    if (!result.ok) setError(refusalText(i18n, result.code));
  };
  const status = ((): { text: string; tone: 'on' | 'idle' | 'error' } => {
    switch (c.capture) {
      case 'listening':
        return { text: t('Listening', { ns: 'labels' }), tone: 'on' };
      case 'paused':
        return { text: t('Paused: your microphone is off', { ns: 'labels' }), tone: 'idle' };
      case 'denied':
        return { text: t('Speech recognition was not allowed', { ns: 'labels' }), tone: 'error' };
      case 'unavailable':
        return { text: t('Speech recognition is not available', { ns: 'labels' }), tone: 'error' };
      default:
        return c.running ? { text: t('Captions are on in this room', { ns: 'labels' }), tone: 'idle' } : { text: t('Captions are off', { ns: 'labels' }), tone: 'idle' };
    }
  })();
  const answered = Object.values(c.consents);
  const accepted = answered.filter(Boolean).length;
  const declined = answered.length - accepted;
  
  return (
    <section
      className="ae-captions"
      data-pinned={c.pinned}
      data-maximized={c.maximized}
      aria-label={t('Live captions', { ns: 'labels' })}
      onKeyDown={onKeyDown}
    >
      <header className="ae-captions__bar">
        <CaptionsIcon className="ae-captions__icon" size={16} />
        <span className="ae-captions__status" data-tone={status.tone} role="status">
          {status.text}
        </span>
        {captioning && (
          <Select
            className="ae-captions__lang"
            label={t('Caption language', { ns: 'labels' })}
            value={c.captureLang ?? ''}
            options={options}
            onValueChange={(lang) => {
              const result = getCaptions().setLanguage(lang);
              setError(result.ok ? null : refusalText(i18n, result.code));
            }}
          />
        )}
        {answered.length > 0 && (
          <span className="ae-captions__answers">{t('{{accepted}} accepted, {{declined}} declined', { ns: 'labels', vars: { accepted, declined } })}</span>
        )}
        <span className="ae-captions__spacer" />
        <BoxButton
          label={c.pinned ? t('Unpin the captions', { ns: 'tooltips' }) : t('Pin the captions under the video', { ns: 'tooltips' })}
          icon={<PinIcon size={16} />}
          pressed={c.pinned}
          tone={c.pinned ? 'active' : 'neutral'}
          onClick={() => {
            setUi({ pinned: !c.pinned });
          }}
        />
        <BoxButton
          label={c.maximized ? t('Restore the captions', { ns: 'tooltips' }) : t('Maximise the captions', { ns: 'tooltips' })}
          icon={c.maximized ? <MinimizeIcon size={16} /> : <MaximizeIcon size={16} />}
          pressed={c.maximized}
          onClick={() => {
            setUi({ maximized: !c.maximized });
          }}
        />
        <BoxButton label={t('Save the transcript', { ns: 'tooltips' })} icon={<DownloadIcon size={16} />} disabled={!hasFinal} onClick={save} />
        <BoxButton
          label={t('Clear the transcript', { ns: 'tooltips' })}
          icon={<TrashIcon size={16} />}
          disabled={c.lines.length === 0}
          onClick={() => {
            collabStore.getState().clearCaptionLines();
          }}
        />
      </header>
      {shown.length === 0 ? (
        <p className="ae-captions__empty">{t('Waiting for someone to speak', { ns: 'labels' })}</p>
      ) : (
        <ul
          ref={log}
          className="ae-captions__lines"
          role="log"
          aria-label={t('Transcript', { ns: 'labels' })}
          aria-live="polite"
          aria-relevant="additions"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {shown.map((line, i) => (
            <li key={keys[i]} className="ae-captions__line" data-final={line.final} aria-hidden={line.final ? undefined : true}>
              <span className="ae-captions__who">{nameOf(line)}</span>
              <span className="ae-captions__text" dir="auto" {...(line.lang === null ? {} : { lang: line.lang })}>
                {line.text}
              </span>
            </li>
          ))}
        </ul>
      )}
      {(captioning || c.capture === 'denied' || c.capture === 'unavailable' || (c.running && isPresenterRole(role))) && (
        <footer className="ae-captions__actions">
          {(captioning || c.capture === 'denied' || c.capture === 'unavailable') && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                getCaptions().stopLocal();
              }}
            >
              {t('Turn off my captions', { ns: 'buttons' })}
            </Button>
          )}
          {c.running && isPresenterRole(role) && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void stopAll()}>
              {t('Stop captions for everyone', { ns: 'buttons' })}
            </Button>
          )}
        </footer>
      )}
      {error !== null && (
        <p className="ae-captions__error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

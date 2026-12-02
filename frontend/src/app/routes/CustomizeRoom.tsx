import { useEffect, useMemo, useRef, useState } from 'react';

import { buildMailto, canWebShare, copyToClipboard, openMailto, RoomQrLazy, shareWithSystem } from '../../features/limen';
import { useI18n } from '../../i18n/react';
import { announce } from '../../ui/announcer';
import { Button } from '../../ui/Button';
import { Select, type SelectOption } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import {
  buildJoinUrl,
  clavisFragment,
  defaultTri,
  DURATION_MAX_MIN,
  DURATION_PRESETS_MIN,
  parseCustomMinutes,
  TRI_KEYS,
  type Tri,
  type TriKey,
} from '../customizeRoom';
import { Link } from '../Link';
import { navigate, SKIP_WAIT_STATE } from '../navigation';
import { Page, TextField } from '../Page';
import { clavisService } from '../services';
import { generateClavis, generateSlug } from '../slug';

const CUSTOM = 'custom';
const NONE = 'none';

/**
 * `/customizeRoom`: builds a join link (`/join/<room>?duration=...&audio=...#clavis=...`) from a few choices, to copy, share through the
 * system share sheet, send by email or open. The link is made of the same join parameters the join page reads (`customizeRoom.ts`).
 *
 * The `#clavis` key (when "End-to-end key in the link" is on) is generated here, kept in a ref and put into the read-only field as a
 * property (never the `value` attribute); it leaves memory with the page. It is appended to the link only for the clipboard, the share
 * sheet and the mail client. "Open room" hands the key to the key service and navigates WITHOUT a fragment, as the new-call page does.
 * The field is always visible and selected on a failed copy, so a missing Clipboard API is not a dead end.
 */
export function CustomizeRoom() {
  const { t } = useI18n();
  const [roomId, setRoomId] = useState(() => generateSlug());
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<string>(NONE);
  const [custom, setCustom] = useState('');
  const [tri, setTri] = useState<Record<TriKey, Tri>>(defaultTri);
  const [e2ee, setE2ee] = useState(false);
  const [status, setStatus] = useState<'idle' | 'copied' | 'copy_failed' | 'share_failed'>('idle');
  const key = useRef<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      key.current = null; // the key goes with the page
    };
  }, []);

  const durationMin = preset === NONE ? null : preset === CUSTOM ? parseCustomMinutes(custom) : Number(preset);
  const customInvalid = preset === CUSTOM && durationMin === null;
  const options = { roomId, name, durationMin, tri };
  const check = buildJoinUrl(window.location.origin, options);
  const valid = check.ok && !customInvalid;
  const roomError = !check.ok && check.error === 'room' ? t('Use letters, digits, dot, underscore or dash (up to 64 characters).') : null;
  const durationError = customInvalid ? t('Enter a whole number of minutes from 1 to {{max}}.', { vars: { max: DURATION_MAX_MIN } }) : null;

  /** The link as it is shared: with the key when there is one. Built when needed, never kept. */
  const link = (): string | null => {
    const k = e2ee ? key.current : null;
    const built = buildJoinUrl(window.location.origin, options, k === null ? '' : clavisFragment(k));
    return built.ok && !customInvalid ? built.url : null;
  };

  // the field shows the link; the value is a property, not an attribute, so the key is not in the DOM markup
  useEffect(() => {
    const el = field.current;
    if (el !== null) el.value = link() ?? '';
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `link` reads the current options and the key ref
  }, [roomId, name, durationMin, tri, e2ee, customInvalid]);

  const toggleE2ee = (on: boolean) => {
    key.current = on ? generateClavis() : null;
    setE2ee(on);
    setStatus('idle');
  };

  const copy = async () => {
    const text = link();
    if (text === null) return;
    if (await copyToClipboard(text)) {
      if (!alive.current) return;
      setStatus('copied');
      announce(t('Invite link copied', { ns: 'toasts' }));
      return;
    }
    if (!alive.current) return;
    setStatus('copy_failed');
    field.current?.focus();
    field.current?.select();
  };
  const share = async () => {
    const text = link();
    if (text === null) return;
    const intro = t('You are invited to the room {{slug}}.', { vars: { slug: roomId } });
    const outcome = await shareWithSystem({ title: intro, text: intro, url: text });
    if (alive.current && (outcome === 'failed' || outcome === 'unsupported')) setStatus('share_failed');
  };
  const email = () => {
    const text = link();
    if (text === null) return;
    const intro = t('You are invited to the room {{slug}}.', { vars: { slug: roomId } });
    openMailto(buildMailto(t('Invitation to the room {{slug}}', { vars: { slug: roomId } }), `${intro}\n\n${text}`));
  };
  const open = () => {
    const path = buildJoinUrl('', options);
    if (!path.ok || customInvalid) return;
    if (e2ee && key.current !== null) void clavisService.adopt(roomId, key.current);
    navigate(path.url, { state: { [SKIP_WAIT_STATE]: true } });
  };

  const durationOptions: SelectOption[] = useMemo(
    () => [
      ...DURATION_PRESETS_MIN.map((m) => ({
        value: m === null ? NONE : String(m),
        label: m === null ? t('No time limit') : m < 60 ? t('{{count}} minutes', { count: m, vars: { count: m } }) : m % 60 === 0 ? t('{{count}} hours', { count: m / 60, vars: { count: m / 60 } }) : t('{{count}} minutes', { count: m, vars: { count: m } }),
      })),
      { value: CUSTOM, label: t('Custom…') },
    ],
    [t],
  );
  const triOptions: SelectOption[] = [
    { value: 'default', label: t('Leave to the guest') },
    { value: 'on', label: t('On') },
    { value: 'off', label: t('Off') },
  ];
  const triLabel: Record<TriKey, string> = {
    audio: t('Microphone at start'),
    video: t('Camera at start'),
    screen: t('Screen sharing at start'),
    chat: t('Chat panel at start'),
    hide: t('Hide own video'),
    notify: t('Email alert when joining'),
    noiseSuppression: t('Noise suppression'),
  };

  return (
    <Page title={t('Customize room')} wide>
      <form
        className="ae-page__form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          open();
        }}
      >
        <div className="ae-page__row">
          <TextField
            id="customize-room"
            label={t('Room name')}
            value={roomId}
            mono
            maxLength={64}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            error={roomError}
            onChange={(e) => {
              setRoomId(e.target.value);
              setStatus('idle');
            }}
          />
          <Button
            onClick={() => {
              setRoomId(generateSlug());
              setStatus('idle');
            }}
          >
            {t('New name', { ns: 'buttons' })}
          </Button>
        </div>
        <div className="ae-page__row">
          <TextField
            id="customize-name"
            label={t('Display name (optional)')}
            value={name}
            maxLength={64}
            autoComplete="off"
            onChange={(e) => {
              setName(e.target.value);
              setStatus('idle');
            }}
          />
        </div>
        <fieldset className="ae-page__fieldset">
          <legend>{t('Time limit')}</legend>
          <div className="ae-page__row">
            <Select
              label={t('Duration')}
              value={preset}
              options={durationOptions}
              onValueChange={(v) => {
                setPreset(v);
                setStatus('idle');
              }}
            />
            {preset === CUSTOM ? (
              <TextField
                id="customize-minutes"
                label={t('Minutes')}
                value={custom}
                inputMode="numeric"
                maxLength={5}
                autoComplete="off"
                error={durationError}
                onChange={(e) => {
                  setCustom(e.target.value);
                  setStatus('idle');
                }}
              />
            ) : null}
          </div>
          <p className="ae-page__hint">{t('The clock starts when the first presenter joins. The room closes 15 seconds after the time is up.')}</p>
        </fieldset>
        <fieldset className="ae-page__fieldset">
          <legend>{t('Options')}</legend>
          <div className="ae-page__grid">
            {TRI_KEYS.map((k) => (
              <div key={k} className="ae-page__option">
                <span id={`customize-${k}`} className="ae-field__label">
                  {triLabel[k]}
                </span>
                <Select
                  labelledBy={`customize-${k}`}
                  value={tri[k]}
                  options={triOptions}
                  onValueChange={(v) => {
                    setTri((prev) => ({ ...prev, [k]: v === 'on' || v === 'off' ? v : 'default' }));
                    setStatus('idle');
                  }}
                />
              </div>
            ))}
          </div>
        </fieldset>
        <Switch checked={e2ee} onCheckedChange={toggleE2ee} label={t('End-to-end key in the link')} />
        <p className="ae-page__hint">
          {t('The key stays in the part of the address after the hash sign and is never sent to the server. Share the full link.')}
        </p>
        <div className="ae-field">
          <label className="ae-field__label" htmlFor="customize-link">
            {t('Invite link')}
          </label>
          <input
            id="customize-link"
            ref={field}
            type="text"
            readOnly
            className="ae-field__input ae-field__input--mono"
            spellCheck={false}
            autoComplete="off"
            onFocus={(e) => {
              e.currentTarget.select();
            }}
          />
        </div>
        {valid ? <RoomQrLazy getText={link} revision={`${roomId}|${name}|${String(durationMin)}|${JSON.stringify(tri)}|${String(e2ee)}`} /> : null}
        <div className="ae-page__actions">
          <Button
            disabled={!valid}
            onClick={() => {
              void copy();
            }}
          >
            {t('Copy link', { ns: 'buttons' })}
          </Button>
          {canWebShare() ? (
            <Button
              disabled={!valid}
              onClick={() => {
                void share();
              }}
            >
              {t('Share…', { ns: 'buttons' })}
            </Button>
          ) : null}
          <Button disabled={!valid} onClick={email}>
            {t('Send by email', { ns: 'buttons' })}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid}>
            {t('Open room', { ns: 'buttons' })}
          </Button>
        </div>
        <p className={status === 'copy_failed' || status === 'share_failed' ? 'ae-page__error' : 'ae-page__hint'} role="status">
          {status === 'copied'
            ? t('Invite link copied', { ns: 'toasts' })
            : status === 'copy_failed'
              ? t('Copying did not work. Select the link and copy it by hand.', { ns: 'labels' })
              : status === 'share_failed'
                ? t('Sharing did not work. Copy the invite link instead.', { ns: 'toasts' })
                : ''}
        </p>
      </form>
      <p className="ae-page__hint">
        <Link to="/">{t('Back to start')}</Link>
      </p>
    </Page>
  );
}

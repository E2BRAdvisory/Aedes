import { useState, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Switch';
import { isValidRoomId } from '../joinParams';
import { navigate, SKIP_WAIT_STATE } from '../navigation';
import { Page, TextField } from '../Page';
import { clavisService } from '../services';
import { generateClavis, generateSlug } from '../slug';

export function NewCall() {
  const { t } = useI18n();
  const [slug, setSlug] = useState(() => generateSlug());
  const [e2ee, setE2ee] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!isValidRoomId(slug)) {
      setError(t('Use letters, digits, dot, underscore or dash (up to 64 characters).'));
      return;
    }
    // The key is handed to the key service (memory + sessionStorage) BEFORE navigating and the URL carries no fragment:
    // no history entry ever holds it, and it survives a login round trip. "Copy link" gets the fragment from
    // `clavisService.shareFragment()`.
    if (e2ee) void clavisService.adopt(slug, generateClavis());
    navigate(`/join/${encodeURIComponent(slug)}`, { state: { [SKIP_WAIT_STATE]: true } });
  };

  return (
    <Page title={t('New call')}>
      <form className="ae-page__form" onSubmit={submit} noValidate>
        <div className="ae-page__row">
          <TextField
            id="newcall-slug"
            label={t('Room name')}
            value={slug}
            mono
            maxLength={64}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            error={error}
            onChange={(e) => {
              setSlug(e.target.value);
              setError(null);
            }}
          />
          <Button
            onClick={() => {
              setSlug(generateSlug());
              setError(null);
            }}
          >
            {t('New name', { ns: 'buttons' })}
          </Button>
        </div>
        <Switch checked={e2ee} onCheckedChange={setE2ee} label={t('End-to-end key in the link')} />
        <p className="ae-page__hint">
          {t('The key stays in the part of the address after the hash sign and is never sent to the server. Share the full link.')}
        </p>
        <div className="ae-page__actions">
          <Button type="submit" variant="primary">
            {t('Start call', { ns: 'buttons' })}
          </Button>
        </div>
      </form>
    </Page>
  );
}

import { useState, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { setJoinToken } from '../joinToken';
import { navigate, SKIP_WAIT_STATE } from '../navigation';
import { Page, TextField } from '../Page';
import { takeAutoJoin } from '../recentRoom';
import { getPagesApi } from '../services';

export function Login() {
  const { t, translateError } = useI18n();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (busy) return;
    if (username.trim() === '' || password === '') {
      setError(t('Enter your username and password.'));
      return;
    }
    setBusy(true);
    setError(null);
    void getPagesApi()
      .login(username.trim(), password)
      .then((result) => {
        if (!result.ok) {
          setError(translateError(result.code, t('Sign-in failed. Check your credentials and try again.')));
          setPassword('');
          setBusy(false);
          return;
        }
        // Minimal memory for the auto-join: the room id (single use, cleared on read) and the token bound to that room.
        const room = takeAutoJoin();
        if (room !== null) setJoinToken(room, result.token);
        navigate(room === null ? '/logged' : `/join/${encodeURIComponent(room)}`, { replace: true, state: { [SKIP_WAIT_STATE]: true } });
      });
  };

  return (
    <Page title={t('Sign in')}>
      <form className="ae-page__form" onSubmit={submit} noValidate>
        <TextField id="login-user" label={t('Username')} value={username} autoComplete="username" autoCapitalize="none" spellCheck={false} onChange={(e) => {
            setUsername(e.target.value);
          }} />
        <TextField id="login-pass" label={t('Password')} type="password" value={password} autoComplete="current-password" onChange={(e) => {
            setPassword(e.target.value);
          }} />
        {error === null ? null : (
          <p className="ae-page__error" role="alert">
            {error}
          </p>
        )}
        <div className="ae-page__actions">
          <Button type="submit" variant="primary" loading={busy}>
            {t('Sign in', { ns: 'buttons' })}
          </Button>
        </div>
      </form>
    </Page>
  );
}

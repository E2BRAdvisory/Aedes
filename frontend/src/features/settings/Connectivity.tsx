import { useEffect, useRef, useState } from 'react';

import { Link } from '../../app/Link';
import { startConnectivityTest, type IceProbeHandle, type IceProbeOutcome, type IceProbeResult } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui';
import './Connectivity.css';

export interface ConnectivityProps {
  /** Starts a probe; the registered one by default. Test seam. */
  start?: () => IceProbeHandle;
}

type State = { phase: 'idle' } | { phase: 'running' } | { phase: 'finished'; outcome: Exclude<IceProbeOutcome, { kind: 'cancelled' }> };

/**
 * Connectivity test: asks the server for short-lived TURN credentials, gathers STUN/TURN candidates on one throw-away
 * connection and shows what answered. One attempt per click; the button is disabled while a test runs. The result
 * (public IP included) stays in this component's state: it is never stored globally, logged or sent anywhere.
 */
export function Connectivity({ start = startConnectivityTest }: ConnectivityProps) {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ phase: 'idle' });
  const current = useRef<IceProbeHandle | null>(null);

  useEffect(
    () => () => {
      const handle = current.current;
      current.current = null;
      handle?.cancel();
    },
    [],
  );

  const run = (): void => {
    if (current.current !== null) return;
    let handle: IceProbeHandle;
    try {
      handle = start();
    } catch {
      setState({ phase: 'finished', outcome: { kind: 'error', reason: 'internal' } });
      return;
    }
    current.current = handle;
    setState({ phase: 'running' });
    void handle.result.then((outcome) => {
      if (current.current !== handle) return;
      current.current = null;
      if (outcome.kind === 'cancelled') setState({ phase: 'idle' });
      else setState({ phase: 'finished', outcome });
    });
  };

  const running = state.phase === 'running';
  const label = running ? t('Testing…', { ns: 'labels' }) : state.phase === 'finished' ? t('Test again', { ns: 'buttons' }) : t('Start test', { ns: 'buttons' });

  return (
    <section className="conn" aria-labelledby="conn-title">
      <h2 id="conn-title" className="conn__title">
        {t('Connectivity test', { ns: 'labels' })}
      </h2>
      <p className="conn__hint">{t('Checks whether this device can reach the STUN and TURN servers that calls rely on.', { ns: 'labels' })}</p>
      <div className="conn__actions">
        <Button variant="primary" onClick={run} disabled={running} loading={running}>
          {label}
        </Button>
      </div>
      <div role="status" className="conn__status">
        {running ? t('Testing the connection…', { ns: 'labels' }) : null}
        {state.phase === 'finished' ? <Summary outcome={state.outcome} /> : null}
      </div>
      {state.phase === 'finished' && state.outcome.kind === 'done' ? <Details result={state.outcome.result} /> : null}
    </section>
  );
}

function Summary({ outcome }: { outcome: Exclude<IceProbeOutcome, { kind: 'cancelled' }> }) {
  const { t } = useI18n();
  if (outcome.kind === 'done') {
    const r = outcome.result;
    if (r.turn && r.stun) return <span>{t('Both servers answered.', { ns: 'labels' })}</span>;
    if (!r.turn) return <span className="conn__fail">{t('The relay (TURN) server could not be reached. Calls may fail behind strict firewalls.', { ns: 'labels' })}</span>;
    return <span className="conn__fail">{t('The STUN server could not be reached.', { ns: 'labels' })}</span>;
  }
  switch (outcome.reason) {
    case 'auth':
      return (
        <span className="conn__fail">
          {t('Sign in to run this test.', { ns: 'labels' })} <Link to="/login">{t('Sign in', { ns: 'buttons' })}</Link>
        </span>
      );
    case 'rate_limited':
      return (
        <span className="conn__fail">
          {outcome.retryAfterSec === undefined
            ? t('Too many tests. Try again later.', { ns: 'labels' })
            : t('Too many tests. Try again in {{seconds}} s.', { ns: 'labels', vars: { seconds: outcome.retryAfterSec } })}
        </span>
      );
    case 'turn_disabled':
      return <span className="conn__fail">{t('TURN is not configured on this server.', { ns: 'labels' })}</span>;
    case 'timeout':
      return <span className="conn__fail">{t('The server did not answer in time. Try again.', { ns: 'labels' })}</span>;
    case 'unsupported':
      return <span className="conn__fail">{t('This browser cannot run the test.', { ns: 'labels' })}</span>;
    default:
      return <span className="conn__fail">{t('The test could not be completed. Try again.', { ns: 'labels' })}</span>;
  }
}

const PLACEHOLDER = '—';

function Details({ result }: { result: IceProbeResult }) {
  const { t } = useI18n();
  const ms = (v: number | null): string => (v === null ? PLACEHOLDER : t('{{value}} ms', { ns: 'labels', vars: { value: Math.round(v) } }));
  const transports = result.turnTransports.map((x) => x.toUpperCase()).join(', ');
  return (
    <>
    {result.relayOnly ? <p className="conn__hint">{t('Calls on this server use only the relay; this test also queries STUN.', { ns: 'labels' })}</p> : null}
    <dl className="conn__list">
      <dt>{t('STUN', { ns: 'labels' })}</dt>
      <dd>
        <span className={result.stun ? 'conn__ok' : 'conn__fail'}>{result.stun ? t('Reachable', { ns: 'labels' }) : t('Unreachable', { ns: 'labels' })}</span>{' '}
        <span className="conn__num">{ms(result.stunMs)}</span>
      </dd>
      <dt>{t('TURN', { ns: 'labels' })}</dt>
      <dd>
        {result.turn ? (
          <span className="conn__relay">{t('Reachable (relay)', { ns: 'labels' })}</span>
        ) : (
          <span className="conn__fail">{result.turnConfigured ? t('Unreachable', { ns: 'labels' }) : t('Not configured on this server', { ns: 'labels' })}</span>
        )}{' '}
        <span className="conn__num">{ms(result.turnMs)}</span>
        {transports === '' ? null : <span className="conn__num"> {transports}</span>}
      </dd>
      <dt>{t('Public IP', { ns: 'labels' })}</dt>
      <dd className="conn__num">{result.publicIp ?? PLACEHOLDER}</dd>
      <dt>{t('Duration', { ns: 'labels' })}</dt>
      <dd className="conn__num">{ms(result.totalMs)}</dd>
    </dl>
    </>
  );
}

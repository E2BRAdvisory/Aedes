import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { retryPeerConnection } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { usePeersStore } from '../../store/peersStore';
import { announce } from '../../ui/announcer';
import { TriangleAlertIcon, WifiIcon } from '../../ui/icons';
import { Tooltip } from '../../ui/Tooltip';
import { deriveIceStatus, pairOf, type IceStatusModel } from './iceModel';

/** The numbers of the status (JetBrains Mono), written out next to the label: colour is never the only signal. */
export function iceNumbers(m: Pick<IceStatusModel, 'kind' | 'rttMs' | 'relayed' | 'connected'>): string {
  if (m.kind === 'direct') return m.rttMs === null ? '' : `(${m.rttMs} ms)`;
  if (m.kind === 'relayed') return `(${m.relayed}/${m.connected})`;
  return '';
}

export interface IceStatusProps {
  /** After a retry click the button stays disabled for this long (or until the state changes). Default 3000 ms. */
  retryCooldownMs?: number;
}

/**
 * Limen: the state of the media paths to the other participants, from `peersStore` (never from a connection object).
 * Verde Ossidiana = every connected pair is direct, Ocra = TURN relay (and nothing else), Terracotta = a pair gave up
 * (with a retry action). It is separate from the signaling badge: media can flow while signaling reconnects.
 *
 * Live regions carry only the translated state, so they speak when the state changes and not at every RTT sample; the
 * numbers are visible text and part of the chip's accessible name and tooltip. Failure has its own stable `alert` node.
 * The store subscription selects primitives (`useShallow`), so a stats sample that changes nothing here re-renders nothing.
 */
export function IceStatus({ retryCooldownMs = 3000 }: IceStatusProps = {}) {
  const { t } = useI18n();
  const joined = useRoomStore((s) => s.connection === 'joined' || s.connection === 'resuming');
  const sel = usePeersStore(
    useShallow((s) => {
      const m = deriveIceStatus([...s.peers.values()].map(pairOf), joined);
      return { kind: m.kind, rttMs: m.rttMs, relayed: m.relayed, connected: m.connected, failed: m.failedPeerIds.join('\n') };
    }),
  );
  const failedPeerIds = useMemo(() => (sel.failed === '' ? [] : sel.failed.split('\n')), [sel.failed]);
  const { kind } = sel;

  const [cooling, setCooling] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  useEffect(() => {
    // the state moved on: the next failure may be retried at once
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setCooling(false);
  }, [kind, sel.failed]);

  const label =
    kind === 'direct'
      ? t('P2P Direct')
      : kind === 'relayed'
        ? t('Relayed')
        : kind === 'failed'
          ? t('Connection failed')
          : kind === 'alone'
            ? t('No one else yet')
            : kind === 'reconnecting'
              ? t('Reconnecting media…')
              : t('Connecting…');
  const numbers = iceNumbers(sel);
  const full = numbers === '' ? label : `${label} ${numbers}`;
  const detail =
    kind === 'direct'
      ? t('Media goes directly between browsers.')
      : kind === 'relayed'
        ? t('{{k}} of {{n}} connections go through the TURN relay.', { ns: 'tooltips', vars: { k: sel.relayed, n: sel.connected } })
        : kind === 'failed'
          ? t('Some connections could not be recovered.')
          : null;
  const failed = kind === 'failed';

  return (
    <span className="ae-ice" data-kind={kind}>
      <Tooltip content={detail === null ? full : `${full}. ${detail}`}>
        <span className="ae-ice__chip" role="group" tabIndex={0} aria-label={full}>
          {failed ? <TriangleAlertIcon /> : <WifiIcon />}
          <span className="ae-ice__text">
            <span className="ae-ice__label" role="status">
              {failed ? '' : label}
            </span>
            <span className="ae-ice__label" role="alert">
              {failed ? label : ''}
            </span>
            {numbers === '' ? null : <span className="ae-ice__num"> {numbers}</span>}
          </span>
        </span>
      </Tooltip>
      {failed ? (
        <button
          type="button"
          className="ae-ice__retry"
          aria-disabled={cooling ? 'true' : undefined}
          onClick={() => {
            if (cooling) return;
            for (const id of failedPeerIds) retryPeerConnection(id);
            announce(t('Retrying the connection', { ns: 'toasts' }));
            setCooling(true);
            if (timer.current !== null) clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              timer.current = null;
              setCooling(false);
            }, retryCooldownMs);
          }}
        >
          {t('Retry', { ns: 'buttons' })}
        </button>
      ) : null}
    </span>
  );
}

import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { acquireNetworkPanel, type PeerStats, type QualityGrade } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { selectPeerList, usePeersStore, type PeerView } from '../../store/peersStore';
import { Graph } from './Graphs';
import { HISTORY_WINDOW, PeerHistory, type HistoryInput } from './history';
import './NetworkPanel.css';

export interface NetworkPanelProps {
  /** Whether the panel is on screen. While true the 1 s sampler runs; it stops (and the history is dropped) otherwise. */
  open?: boolean;
  /** Time step of the history (ms); 1000 = the sampler's cadence. */
  tickMs?: number;
  /** Interval source (test seam). */
  timers?: { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
}

const REAL_TIMERS = {
  setInterval: (fn: () => void, ms: number): unknown => globalThis.setInterval(fn, ms),
  clearInterval: (h: unknown): void => {
    globalThis.clearInterval(h as ReturnType<typeof setInterval>);
  },
};

const DASH = '—';

function inputOf(peer: PeerView): HistoryInput {
  const s = peer.stats;
  return {
    peerId: peer.peerId,
    stats: s,
    sample: s === undefined ? null : { inKbps: s.bitrateInKbps, outKbps: s.bitrateOutKbps, rttMs: s.rttMs ?? peer.connection.rttMs, lossPct: s.lossPct, jitterMs: s.jitterMs },
  };
}

/**
 * Network panel: per participant bitrate in/out, loss, jitter, RTT, path (direct/relay), resolution, fps, codec,
 * limitation and a quality grade, plus short trend graphs. It tells the stats sampler that it is visible for as long as
 * it is mounted and open; the cleanup always runs (close, unmount, error boundary), so the sampler cannot be left on.
 */
export function NetworkPanel({ open = true, tickMs = 1000, timers = REAL_TIMERS }: NetworkPanelProps) {
  const { t, language } = useI18n();
  const headingId = useId();
  const peers = usePeersStore(useShallow(selectPeerList));
  const [history] = useState(() => new PeerHistory());
  useSyncExternalStore(history.subscribe, history.getVersion, history.getVersion);

  useEffect(() => {
    if (!open) return undefined;
    const release = acquireNetworkPanel();
    const handle = timers.setInterval(() => {
      history.tick();
    }, tickMs);
    return () => {
      timers.clearInterval(handle);
      release();
      history.clear();
    };
  }, [open, history, tickMs, timers]);

  useEffect(() => {
    if (open) history.ingest(peers.map(inputOf));
  }, [open, peers, history]);

  if (!open) return null;

  const nf = (digits: number) => new Intl.NumberFormat(language, { maximumFractionDigits: digits });
  const num = (v: number | null, digits = 1): string => (v === null || !Number.isFinite(v) ? DASH : nf(digits).format(v));
  const kbps = (v: number | null): string =>
    v === null || !Number.isFinite(v)
      ? DASH
      : v >= 1000
        ? t('{{value}} Mbps', { ns: 'labels', vars: { value: nf(2).format(v / 1000) } })
        : t('{{value}} kbps', { ns: 'labels', vars: { value: nf(0).format(v) } });
  const ms = (v: number | null): string => (v === null || !Number.isFinite(v) ? DASH : t('{{value}} ms', { ns: 'labels', vars: { value: num(v, 0) } }));
  const pct = (v: number | null): string => (v === null || !Number.isFinite(v) ? DASH : t('{{value}} %', { ns: 'labels', vars: { value: num(v, 1) } }));

  return (
    <section className="netp" aria-labelledby={headingId}>
      <h2 id={headingId} className="netp__title">
        {t('Network', { ns: 'labels' })}
      </h2>
      {peers.length === 0 ? <p className="netp__empty">{t('No other participants yet.', { ns: 'labels' })}</p> : null}
      <ul className="netp__peers">
        {peers.map((peer) => (
          <PeerCard key={peer.peerId} peer={peer} samples={history.samples(peer.peerId)} fmt={{ kbps, ms, pct, num }} />
        ))}
      </ul>
    </section>
  );
}

interface Fmt {
  kbps: (v: number | null) => string;
  ms: (v: number | null) => string;
  pct: (v: number | null) => string;
  num: (v: number | null, digits?: number) => string;
}

function PeerCard({ peer, samples, fmt }: { peer: PeerView; samples: ReturnType<PeerHistory['samples']>; fmt: Fmt }) {
  const { t } = useI18n();
  const id = useId();
  const stats: PeerStats | undefined = peer.stats;
  const path = peer.connection.path;
  const resolution =
    stats === undefined || stats.width === null || stats.height === null
      ? DASH
      : `${fmt.num(stats.width, 0)}×${fmt.num(stats.height, 0)}${stats.fps === null ? '' : ` @ ${t('{{value}} fps', { ns: 'labels', vars: { value: fmt.num(stats.fps, 0) } })}`}`;

  return (
    <li className="netp__peer">
      <h3 id={id} className="netp__name">
        {peer.name}
      </h3>
      <p className="netp__badges">
        <PathBadge path={path} />
        <GradeBadge grade={stats?.grade ?? 'unknown'} />
      </p>
      {stats === undefined ? <p className="netp__empty">{t('Waiting for the first sample…', { ns: 'labels' })}</p> : null}
      <dl className="netp__list" aria-labelledby={id}>
        <Row label={t('Bitrate in', { ns: 'labels' })} value={fmt.kbps(stats?.bitrateInKbps ?? null)} />
        <Row label={t('Bitrate out', { ns: 'labels' })} value={fmt.kbps(stats?.bitrateOutKbps ?? null)} />
        <Row label={t('Packet loss', { ns: 'labels' })} value={fmt.pct(stats?.lossPct ?? null)} />
        <Row label={t('Jitter', { ns: 'labels' })} value={fmt.ms(stats?.jitterMs ?? null)} />
        <Row label={t('Round trip', { ns: 'labels' })} value={fmt.ms(stats?.rttMs ?? peer.connection.rttMs)} />
        <Row label={t('Video', { ns: 'labels' })} value={resolution} />
        <Row label={t('Codec', { ns: 'labels' })} value={stats?.codec ?? DASH} />
        <Row label={t('Limitation', { ns: 'labels' })} value={limitationText(t, stats?.limitation ?? null)} plain />
      </dl>
      {samples.length > 0 ? (
        <div className="netp__graphs">
          <Graph
            title={t('Bitrate', { ns: 'labels' })}
            slots={HISTORY_WINDOW}
            format={fmt.kbps}
            series={[
              { id: 'in', label: t('In', { ns: 'labels' }), tone: 'in', values: samples.map((s) => s.inKbps) },
              { id: 'out', label: t('Out', { ns: 'labels' }), tone: 'out', values: samples.map((s) => s.outKbps) },
            ]}
          />
          <Graph title={t('Round trip', { ns: 'labels' })} slots={HISTORY_WINDOW} format={fmt.ms} series={[{ id: 'rtt', label: t('Round trip', { ns: 'labels' }), tone: 'in', values: samples.map((s) => s.rttMs) }]} />
          <Graph title={t('Packet loss', { ns: 'labels' })} slots={HISTORY_WINDOW} format={fmt.pct} series={[{ id: 'loss', label: t('Packet loss', { ns: 'labels' }), tone: 'in', values: samples.map((s) => s.lossPct) }]} />
        </div>
      ) : null}
    </li>
  );
}

function Row({ label, value, plain = false }: { label: string; value: string; plain?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={plain ? undefined : 'netp__num'}>{value}</dd>
    </>
  );
}

function limitationText(t: (k: string, o?: { ns: 'labels' }) => string, v: PeerStats['limitation']): string {
  switch (v) {
    case 'none':
      return t('None', { ns: 'labels' });
    case 'cpu':
      return t('Processor', { ns: 'labels' });
    case 'bandwidth':
      return t('Bandwidth', { ns: 'labels' });
    case 'other':
      return t('Other', { ns: 'labels' });
    default:
      return DASH;
  }
}

/** Direct = Verde Ossidiana, relay = Ocra (the only use of ochre here). Always text, never colour alone. */
function PathBadge({ path }: { path: PeerView['connection']['path'] }) {
  const { t } = useI18n();
  const label = path === 'direct' ? t('Direct', { ns: 'labels' }) : path === 'relayed' ? t('Relay', { ns: 'labels' }) : DASH;
  return (
    <span className={`netp__badge netp__badge--${path}`}>
      <span className="netp__visually-hidden">{t('Path', { ns: 'labels' })}: </span>
      {label}
    </span>
  );
}

const GRADE_GLYPH: Record<QualityGrade, string> = { good: '●', fair: '◐', poor: '▲', unknown: '○' };

function GradeBadge({ grade }: { grade: QualityGrade }) {
  const { t } = useI18n();
  const label =
    grade === 'good' ? t('Good', { ns: 'labels' }) : grade === 'fair' ? t('Fair', { ns: 'labels' }) : grade === 'poor' ? t('Poor', { ns: 'labels' }) : t('Unknown', { ns: 'labels' });
  return (
    <span className={`netp__badge netp__badge--grade-${grade}`}>
      <span aria-hidden="true">{GRADE_GLYPH[grade]} </span>
      <span className="netp__visually-hidden">{t('Quality', { ns: 'labels' })}: </span>
      {label}
    </span>
  );
}

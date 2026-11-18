import { useI18n } from '../../i18n/react';
import { summarize } from './history';
import './Graphs.css';

export interface GraphSeries {
  id: string;
  /** Translated name (also used in the text summary). */
  label: string;
  values: readonly (number | null)[];
  /** CSS class suffix: `in` (primary stroke) or `out` (secondary stroke). */
  tone: 'in' | 'out';
}

export interface GraphProps {
  title: string;
  series: readonly GraphSeries[];
  /** Number of slots on the x axis (the window). */
  slots: number;
  /** Formats a value with its unit (localised by the caller). */
  format: (value: number) => string;
}

const W = 240;
const H = 56;

/**
 * Splits a series into runs of known points: an unknown or non-numeric sample breaks the line instead of drawing a zero.
 * Negative values are drawn as 0; every coordinate stays inside the viewBox and is finite. A run of one point is a
 * single `x,y` (no space), which the component draws as a dot.
 */
export function segments(values: readonly unknown[], slots: number, max: number): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const n = Number.isFinite(slots) && slots >= 2 ? Math.floor(slots) : 2;
  const top = Number.isFinite(max) && max > 0 ? max : 0;
  const shown = values.length > n ? values.slice(values.length - n) : values;
  const step = W / (n - 1);
  const offset = n - shown.length;
  shown.forEach((v, i) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      if (run.length > 0) out.push(run.join(' '));
      run = [];
      return;
    }
    const x = Math.min(W, Math.max(0, (offset + i) * step));
    const y = H - (top > 0 ? Math.min(Math.max(v, 0) / top, 1) : 0) * H;
    run.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (run.length > 0) out.push(run.join(' '));
  return out;
}

/**
 * Trend graph drawn by hand in SVG (no chart library). The drawing is `aria-hidden`; the same information is available as
 * text right below it (minimum, average and maximum of the window per series). Nothing is animated.
 */
export function Graph({ title, series, slots, format }: GraphProps) {
  const { t } = useI18n();
  const all = series.flatMap((s) => s.values);
  const stats = summarize(all);
  const max = stats === null ? 0 : Math.max(stats.max, 0);
  return (
    <figure className="graph">
      <figcaption className="graph__title">{title}</figcaption>
      <svg className="graph__svg" viewBox={`0 0 ${String(W)} ${String(H)}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <line className="graph__base" x1="0" y1={H} x2={W} y2={H} />
        {series.map((s) =>
          segments(s.values, slots, max).map((points, i) => {
            const key = `${s.id}-${String(i)}`;
            if (points.includes(' ')) return <polyline key={key} className={`graph__line graph__line--${s.tone}`} points={points} />;
            const [cx = '0', cy = '0'] = points.split(',');
            return <circle key={key} className={`graph__dot graph__dot--${s.tone}`} cx={cx} cy={cy} r="2" />;
          }),
        )}
      </svg>
      <ul className="graph__summary">
        {series.map((s) => {
          const sm = summarize(s.values);
          return (
            <li key={s.id}>
              <span className={`graph__key graph__key--${s.tone}`} aria-hidden="true" />
              <span>{s.label}: </span>
              <span className="graph__num">
                {sm === null
                  ? '—'
                  : t('min {{min}}, avg {{avg}}, max {{max}}', { ns: 'labels', vars: { min: format(sm.min), avg: format(sm.avg), max: format(sm.max) } })}
              </span>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}

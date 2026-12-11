/**
 * 手画 SVG 图表(不引图表库 —— 依赖只有 react/react-dom)。
 *
 * 约定:数值一律用 --f-mono 右对齐,便于核对账;
 * 读不到的值不画成 0(传入 null 的点断线,不留一根假的柱子)。
 */

export interface BarPoint {
  label: string;
  value: number | null;
  sub?: string;
}

export function BarChart(props: {
  points: BarPoint[];
  height?: number;
  format?: (v: number) => string;
  color?: string;
  emptyText?: string;
}) {
  const height = props.height ?? 132;
  const format = props.format ?? ((v: number) => String(v));
  const values = props.points.map((p) => p.value ?? 0);
  const max = Math.max(1, ...values);
  const width = 100;
  const gap = props.points.length > 1 ? 100 / props.points.length / 3 : 0;
  const barW = props.points.length > 0 ? Math.max(0.6, 100 / props.points.length - gap) : 0;
  const hasData = props.points.some((p) => p.value !== null && p.value !== 0);

  if (!hasData) {
    return <div className="chart-empty">{props.emptyText ?? '还没有数据'}</div>;
  }
  return (
    <div className="chart">
      <svg viewBox={'0 0 ' + width + ' ' + height} preserveAspectRatio="none" className="chart-svg" role="img">
        {props.points.map((p, i) => {
          if (p.value === null) return null;
          const h = Math.max(0.6, (p.value / max) * (height - 18));
          const x = i * (100 / props.points.length) + gap / 2;
          return (
            <rect
              key={p.label + i}
              x={x}
              y={height - h}
              width={barW}
              height={h}
              rx={0.6}
              fill={props.color ?? 'var(--accent)'}
              opacity={0.85}
            />
          );
        })}
      </svg>
      <div className="chart-axis">
        {props.points.map((p, i) => (
          <span key={p.label + i} className="chart-tick">
            {p.label}
          </span>
        ))}
      </div>
      <div className="chart-peak">
        峰值 {format(max)}
        {props.points.length > 0 ? ' · 末值 ' + (props.points[props.points.length - 1]?.value === null ? '—' : format(props.points[props.points.length - 1]?.value ?? 0)) : ''}
      </div>
    </div>
  );
}

export interface LineSeries {
  label: string;
  color: string;
  points: Array<number | null>;
}

export function LineChart(props: {
  labels: string[];
  series: LineSeries[];
  height?: number;
  format?: (v: number) => string;
  emptyText?: string;
}) {
  const height = props.height ?? 140;
  const format = props.format ?? ((v: number) => String(v));
  const all = props.series.flatMap((s) => s.points.filter((p): p is number => p !== null));
  if (all.length === 0) {
    return <div className="chart-empty">{props.emptyText ?? '还没有数据'}</div>;
  }
  const max = Math.max(1, ...all);
  const n = props.labels.length;
  const xAt = (i: number): number => (n <= 1 ? 50 : (i / (n - 1)) * 100);
  const yAt = (v: number): number => height - 6 - (v / max) * (height - 20);

  return (
    <div className="chart">
      <svg viewBox={'0 0 100 ' + height} preserveAspectRatio="none" className="chart-svg" role="img">
        {props.series.map((s) => {
          const d = s.points
            .map((p, i) => (p === null ? null : (i === 0 ? 'M' : 'L') + xAt(i).toFixed(2) + ' ' + yAt(p).toFixed(2)))
            .filter((seg): seg is string => seg !== null)
            .join(' ');
          if (!d) return null;
          return <path key={s.label} d={d} fill="none" stroke={s.color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />;
        })}
      </svg>
      <div className="chart-axis">
        {props.labels.map((l, i) => (
          <span key={l + i} className="chart-tick">
            {l}
          </span>
        ))}
      </div>
      <div className="chart-legend">
        {props.series.map((s) => (
          <span key={s.label} className="legend-item">
            <i style={{ background: s.color }} />
            {s.label}
            <b className="mono">{format(s.points.filter((p): p is number => p !== null).slice(-1)[0] ?? 0)}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

/** 双柱对比(应收 vs 成本 vs 毛利)。 */
export function GroupedBars(props: {
  labels: string[];
  series: Array<{ label: string; color: string; points: Array<number | null> }>;
  height?: number;
  format?: (v: number) => string;
  emptyText?: string;
}) {
  const height = props.height ?? 150;
  const format = props.format ?? ((v: number) => String(v));
  const all = props.series.flatMap((s) => s.points.filter((p): p is number => p !== null));
  if (all.length === 0) {
    return <div className="chart-empty">{props.emptyText ?? '还没有数据'}</div>;
  }
  const max = Math.max(1, ...all);
  const n = Math.max(1, props.labels.length);
  const groupW = 100 / n;
  const barW = Math.max(0.5, (groupW * 0.72) / props.series.length);

  return (
    <div className="chart">
      <svg viewBox={'0 0 100 ' + height} preserveAspectRatio="none" className="chart-svg" role="img">
        {props.labels.map((_, i) => {
          const gx = i * groupW + groupW * 0.14;
          return props.series.map((s, j) => {
            const v = s.points[i];
            if (v === null || v === undefined) return null;
            const h = Math.max(0.4, (v / max) * (height - 18));
            return (
              <rect
                key={i + '-' + j}
                x={gx + j * barW}
                y={height - h}
                width={barW * 0.86}
                height={h}
                rx={0.5}
                fill={s.color}
                opacity={0.88}
              />
            );
          });
        })}
      </svg>
      <div className="chart-axis">
        {props.labels.map((l, i) => (
          <span key={l + i} className="chart-tick">
            {l}
          </span>
        ))}
      </div>
      <div className="chart-legend">
        {props.series.map((s) => (
          <span key={s.label} className="legend-item">
            <i style={{ background: s.color }} />
            {s.label}
            <b className="mono">{format(s.points.filter((p): p is number => p !== null).slice(-1)[0] ?? 0)}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { HistoryPoint, HistoryRange } from '../../../shared/api.ts';
import { DAY, formatAbsolute, formatLatency, formatNumber, formatShortDateTime, HOUR, MINUTE } from '../lib/format.ts';
import { useIsNarrow } from '../lib/hooks.ts';
import { thinTicks } from '../lib/ticks.ts';
import { IconChevronDown } from './icons.tsx';

const RANGE_MS: Record<HistoryRange, number> = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * DAY, '30d': 30 * DAY };
const RANGE_TEXT: Record<HistoryRange, string> = {
  '1h': 'der letzten Stunde',
  '24h': 'der letzten 24 Stunden',
  '7d': 'der letzten 7 Tage',
  '30d': 'der letzten 30 Tage',
};

const FAILURE_BAND = 8;

function describePoint(point: HistoryPoint): string {
  const value = point.avgMs === null ? 'kein Messwert' : formatLatency(point.avgMs);
  const failures = point.down > 0 ? `, ${point.down} ${point.down === 1 ? 'Fehlschlag' : 'Fehlschläge'}` : '';
  return `${formatAbsolute(point.at)}: ${value}${failures}`;
}

function niceCeil(value: number): number {
  if (value <= 0) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (value <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}

function yTicks(max: number): number[] {
  return [0, max / 2, max];
}

function formatTick(value: number, range: HistoryRange): string {
  const date = new Date(value);
  if (range === '1h' || range === '24h') {
    return date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric' });
}

/** Ticks on round local times, so the labels read 12:00 and not 11:37. */
function xTicks(start: number, end: number, range: HistoryRange, narrow: boolean): number[] {
  const steps: Record<HistoryRange, [number, number]> = {
    '1h': [15 * MINUTE, 20 * MINUTE],
    '24h': [6 * HOUR, 8 * HOUR],
    '7d': [DAY, 2 * DAY],
    '30d': [7 * DAY, 10 * DAY],
  };
  const step = steps[range][narrow ? 1 : 0];
  const offset = new Date(start).getTimezoneOffset() * MINUTE;
  const ticks: number[] = [];
  let tick = Math.ceil((start - offset) / step) * step + offset;
  for (; tick <= end; tick += step) ticks.push(tick);
  return ticks;
}

function failureSummary(sections: number): string {
  if (sections === 0) return 'keine Fehlschläge';
  return sections === 1 ? '1 Abschnitt mit Fehlschlägen' : `${sections} Abschnitte mit Fehlschlägen`;
}

/** Scrolls sideways, and fades out at the edge for as long as more columns lie beyond it. */
function TableScroll({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);

  const update = useCallback(() => {
    const element = ref.current;
    if (element) setMore(element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
  }, []);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    // While the disclosure is closed there is nothing to measure.
    const details = element.closest('details');
    details?.addEventListener('toggle', update);
    return () => {
      observer.disconnect();
      details?.removeEventListener('toggle', update);
    };
  }, [update]);

  return (
    <div ref={ref} className={`chart-table-scroll${more ? ' has-more' : ''}`} tabIndex={0} role="region" aria-label="Werte als Tabelle" onScroll={update}>
      {children}
    </div>
  );
}

type Props = { points: HistoryPoint[]; range: HistoryRange; now: number; refreshing: boolean };

export function LatencyChart({ points, range, now: clock, refreshing }: Props) {
  // The shared clock ticks coarsely, so the newest point may be slightly ahead of it.
  const now = Math.max(clock, points[points.length - 1]?.at ?? clock);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [rootFontPx, setRootFontPx] = useState(16);
  const narrow = useIsNarrow();
  // The tick labels follow the text-size setting, so the room for them has to follow as well.
  const scale = rootFontPx / 16;
  const margin = { top: 10, right: 12, bottom: 34 * scale, left: 46 * scale };
  const height = (narrow ? 200 : 232) + margin.bottom - 34;
  const [active, setActive] = useState<number | null>(null);
  const [liveText, setLiveText] = useState('');
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tooltipSize, setTooltipSize] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const element = tooltipRef.current;
    if (!element) return;
    const next = { width: element.offsetWidth, height: element.offsetHeight };
    setTooltipSize((current) => (current.width === next.width && current.height === next.height ? current : next));
  });

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(entry?.contentRect.width ?? 0);
      setRootFontPx(Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const start = now - RANGE_MS[range];
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const plotHeight = height - margin.top - margin.bottom;

  const model = useMemo(() => {
    const measured = points.filter((point) => point.avgMs !== null);
    const peak = Math.max(0, ...measured.map((point) => point.avgMs ?? 0));
    const yMax = niceCeil(peak * 1.08);
    const x = (at: number) => margin.left + ((at - start) / (now - start)) * plotWidth;
    const y = (ms: number) => margin.top + plotHeight - (ms / yMax) * plotHeight;

    // A bucket without a value, or a hole in time, breaks the line instead of bridging an unknown.
    const deltas = points.slice(1).map((point, index) => point.at - (points[index]?.at ?? point.at));
    const sorted = [...deltas].sort((a, b) => a - b);
    const typical = sorted[Math.floor(sorted.length / 2)] ?? RANGE_MS[range];
    const segments: HistoryPoint[][] = [];
    let current: HistoryPoint[] = [];
    let previous: HistoryPoint | null = null;
    for (const point of points) {
      if (point.avgMs === null) {
        if (current.length > 0) segments.push(current);
        current = [];
      } else {
        if (previous && point.at - previous.at > typical * 2.5 && current.length > 0) {
          segments.push(current);
          current = [];
        }
        current.push(point);
      }
      previous = point;
    }
    if (current.length > 0) segments.push(current);

    const baseline = margin.top + plotHeight;
    const lines = segments
      .filter((segment) => segment.length > 1)
      .map((segment) => segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.at).toFixed(1)} ${y(point.avgMs ?? 0).toFixed(1)}`).join(''));
    const areas = segments
      .filter((segment) => segment.length > 1)
      .map((segment) => {
        const first = segment[0] as HistoryPoint;
        const last = segment[segment.length - 1] as HistoryPoint;
        const top = segment.map((point) => `L${x(point.at).toFixed(1)} ${y(point.avgMs ?? 0).toFixed(1)}`).join('');
        return `M${x(first.at).toFixed(1)} ${baseline}${top}L${x(last.at).toFixed(1)} ${baseline}Z`;
      });
    const lonePoints = segments.filter((segment) => segment.length === 1).map((segment) => segment[0] as HistoryPoint);
    const failures = points.filter((point) => point.down > 0);
    const lastMeasured = measured[measured.length - 1] ?? null;
    const average = measured.length > 0 ? measured.reduce((sum, point) => sum + (point.avgMs ?? 0), 0) / measured.length : null;

    return { yMax, x, y, lines, areas, lonePoints, failures, lastMeasured, baseline, peak, average };
  }, [points, start, now, plotWidth, plotHeight, range, margin.left, margin.top]);

  const clampActive = active !== null && active >= points.length ? null : active;
  const activePoint = clampActive === null ? null : (points[clampActive] ?? null);

  const nearestIndex = (clientX: number): number | null => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect || points.length === 0) return null;
    const at = start + ((clientX - rect.left - margin.left) / Math.max(1, plotWidth)) * (now - start);
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    points.forEach((point, index) => {
      const distance = Math.abs(point.at - at);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    return best;
  };

  const onPointer = (event: PointerEvent<HTMLDivElement>) => setActive(nearestIndex(event.clientX));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (points.length === 0) return;
    const last = points.length - 1;
    const current = clampActive ?? last;
    const next: Record<string, number> = {
      ArrowLeft: Math.max(0, current - 1),
      ArrowRight: Math.min(last, current + 1),
      Home: 0,
      End: last,
    };
    const target = next[event.key];
    if (target !== undefined) {
      event.preventDefault();
      setActive(target);
      const point = points[target];
      if (point) setLiveText(describePoint(point));
    } else if (event.key === 'Escape') {
      setActive(null);
    }
  };

  const summary =
    model.average === null
      ? `Keine Messwerte ${RANGE_TEXT[range]}.`
      : `Antwortzeit ${RANGE_TEXT[range]}: im Schnitt ${formatLatency(model.average)}, höchstens ${formatLatency(model.peak)}, ${failureSummary(model.failures.length)}. Mit den Pfeiltasten lassen sich einzelne Werte ansehen.`;

  const tooltipX = activePoint ? model.x(activePoint.at) : 0;
  // Beside the crosshair, on whichever side it fits, and never over the point it describes.
  const tooltipRight = tooltipX + 12;
  const tooltipPreferred = tooltipRight + tooltipSize.width > width ? tooltipX - 12 - tooltipSize.width : tooltipRight;
  const tooltipLeft = Math.min(Math.max(0, tooltipPreferred), Math.max(0, width - tooltipSize.width));
  const pointInTopThird = activePoint?.avgMs != null && model.y(activePoint.avgMs) < margin.top + plotHeight / 3;
  const tooltipTop = pointInTopThird ? model.baseline - tooltipSize.height - 4 : 4;

  const allXTicks = xTicks(start, now, range, narrow);
  // Keep every nth label when the text-size setting leaves no room for all of them.
  const tickSpacing = allXTicks.length > 1 ? model.x(allXTicks[1] as number) - model.x(allXTicks[0] as number) : Number.POSITIVE_INFINITY;
  const tickEvery = Math.max(1, Math.ceil((0.6875 * rootFontPx * 3 + 8) / Math.max(1, tickSpacing)));
  const visibleXTicks = allXTicks.filter((_, index) => index % tickEvery === 0);

  return (
    <div className={`chart${refreshing ? ' is-refreshing' : ''}`}>
      <div
        ref={wrapRef}
        className="chart-plot"
        style={{ height }}
        tabIndex={points.length > 0 ? 0 : undefined}
        role="group"
        aria-label={summary}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') setActive(null);
        }}
        onPointerCancel={() => setActive(null)}
        onKeyDown={onKeyDown}
        onBlur={() => setActive(null)}
      >
        {width > 0 && (
          <svg width={width} height={height} aria-hidden="true">
            {points.length > 0 && yTicks(model.yMax).map((tick) => (
              <g key={tick}>
                <line x1={margin.left} x2={width - margin.right} y1={model.y(tick)} y2={model.y(tick)} className="chart-grid" />
                <text x={margin.left - 8} y={model.y(tick)} dy="0.32em" textAnchor="end" className="chart-tick">
                  {formatNumber(tick)}
                </text>
              </g>
            ))}
            {model.areas.map((path, index) => (
              <path key={index} d={path} className="chart-area" />
            ))}
            {model.lines.map((path, index) => (
              <path key={index} d={path} className="chart-line" />
            ))}
            {model.lonePoints.map((point) => (
              <circle key={point.at} cx={model.x(point.at)} cy={model.y(point.avgMs ?? 0)} r={2.5} className="chart-dot-small" />
            ))}
            {thinTicks(model.failures.map((point) => model.x(point.at)), 5).map((x) => (
              <rect key={x} x={x - 1.5} y={model.baseline + 4} width={3} height={FAILURE_BAND} rx={1} className="chart-failure" />
            ))}
            {visibleXTicks.map((tick) => (
              <text key={tick} x={model.x(tick)} y={height - 4} textAnchor="middle" className="chart-tick">
                {formatTick(tick, range)}
              </text>
            ))}
            {model.lastMeasured && !activePoint && (
              <circle cx={model.x(model.lastMeasured.at)} cy={model.y(model.lastMeasured.avgMs ?? 0)} r={4} className="chart-end" />
            )}
            {activePoint && (
              <>
                <line x1={tooltipX} x2={tooltipX} y1={margin.top} y2={model.baseline} className="chart-crosshair" />
                {activePoint.avgMs !== null && (
                  <circle cx={tooltipX} cy={model.y(activePoint.avgMs)} r={4} className="chart-end" />
                )}
              </>
            )}
          </svg>
        )}

        {points.length === 0 && <p className="chart-empty">Noch keine Messwerte in diesem Zeitraum</p>}

        {activePoint && (
          <div ref={tooltipRef} className="chart-tooltip" style={{ left: tooltipLeft, top: tooltipTop }}>
            <strong className="tabular">{activePoint.avgMs === null ? 'Kein Messwert' : formatLatency(activePoint.avgMs)}</strong>
            {activePoint.minMs !== null && activePoint.maxMs !== null && activePoint.maxMs !== activePoint.minMs && (
              <span className="tabular">
                {formatLatency(activePoint.minMs)} bis {formatLatency(activePoint.maxMs)}
              </span>
            )}
            {activePoint.down > 0 && (
              <span className="chart-tooltip-failure tabular">
                {activePoint.down} {activePoint.down === 1 ? 'Fehlschlag' : 'Fehlschläge'}
              </span>
            )}
            <span>{formatAbsolute(activePoint.at)}</span>
          </div>
        )}
      </div>

      <p className="sr-only" aria-live="polite">
        {liveText}
      </p>

      {model.failures.length > 0 && (
        <ul className="chart-legend" aria-label="Legende">
          <li>
            <span className="legend-line" aria-hidden="true" />
            Antwortzeit
          </li>
          <li>
            <span className="legend-tick" aria-hidden="true" />
            Fehlschläge
          </li>
        </ul>
      )}

      {points.length > 0 && (
        <details className="chart-table">
          <summary>
            <span>Werte als Tabelle</span>
            <IconChevronDown size={16} className="disclosure-icon" />
          </summary>
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th scope="col">Zeit</th>
                  <th scope="col">Ø</th>
                  <th scope="col">Min.</th>
                  <th scope="col">Max.</th>
                  <th scope="col">Erfolg</th>
                  <th scope="col">Fehlschlag</th>
                </tr>
              </thead>
              <tbody>
                {[...points].reverse().map((point) => (
                  <tr key={point.at}>
                    <td>{narrow ? formatShortDateTime(point.at) : formatAbsolute(point.at)}</td>
                    <td>{formatLatency(point.avgMs)}</td>
                    <td>{formatLatency(point.minMs)}</td>
                    <td>{formatLatency(point.maxMs)}</td>
                    <td>{point.up}</td>
                    <td>{point.down}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </details>
      )}
    </div>
  );
}

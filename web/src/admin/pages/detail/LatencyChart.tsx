// Response time of a monitor over the chosen range, in the colours of the kit: the average as a
// cerulean line, the spread between fastest and slowest check as a light band, failed checks as
// rose and warnings as amber marks under the axis. Pointer and arrow keys show single values, a
// table below carries every value for screen readers and for reading exact numbers.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { HistoryPoint, HistoryRange } from '../../../../../shared/api.ts';
import { cx } from '../../../kit/kit.tsx';
import { Icon } from '../../../kit/icons.tsx';
import { DAY, formatAbsolute, formatLatency, formatNumber, formatShortDateTime, HOUR, MINUTE } from '../../../lib/format.ts';
import { useIsNarrow } from '../../../lib/hooks.ts';
import { thinTicks } from '../../../lib/ticks.ts';

const RANGE_MS: Record<HistoryRange, number> = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * DAY, '30d': 30 * DAY };
const RANGE_TEXT: Record<HistoryRange, string> = {
  '1h': 'der letzten Stunde',
  '24h': 'der letzten 24 Stunden',
  '7d': 'der letzten 7 Tage',
  '30d': 'der letzten 30 Tage',
};

const MARK_BAND = 8;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describePoint(point: HistoryPoint): string {
  const value = point.avgMs === null ? 'kein Messwert' : formatLatency(point.avgMs);
  const failures = point.down > 0 ? `, ${plural(point.down, 'Fehlschlag', 'Fehlschläge')}` : '';
  const warnings = point.warn > 0 ? `, ${plural(point.warn, 'Warnung', 'Warnungen')}` : '';
  return `${formatAbsolute(point.at)}: ${value}${failures}${warnings}`;
}

function niceCeil(value: number): number {
  if (value <= 0) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (value <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}

function formatTick(value: number, range: HistoryRange): string {
  const date = new Date(value);
  if (range === '1h' || range === '24h') return date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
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
  for (let tick = Math.ceil((start - offset) / step) * step + offset; tick <= end; tick += step) ticks.push(tick);
  return ticks;
}

function marksSummary(down: number, warn: number): string {
  const parts = [
    down === 0 ? 'keine Fehlschläge' : down === 1 ? '1 Abschnitt mit Fehlschlägen' : `${down} Abschnitte mit Fehlschlägen`,
    warn === 0 ? null : warn === 1 ? '1 Abschnitt mit Warnungen' : `${warn} Abschnitte mit Warnungen`,
  ];
  return parts.filter(Boolean).join(', ');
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
    <div className="relative">
      <div
        ref={ref}
        className="max-h-96 overflow-auto rounded-lg border border-gray-200 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 dark:border-gray-700"
        tabIndex={0}
        role="region"
        aria-label="Werte als Tabelle"
        onScroll={update}
      >
        {children}
      </div>
      {more && <div className="pointer-events-none absolute inset-y-px right-px w-8 rounded-r-lg bg-linear-to-l from-white dark:from-gray-800" aria-hidden="true" />}
    </div>
  );
}

/** Legend entry: a small sample of the mark and its name. */
function LegendItem({ sample, children }: { sample: string; children: ReactNode }) {
  return (
    <li className="inline-flex items-center gap-1.5">
      <span className={sample} aria-hidden="true" />
      {children}
    </li>
  );
}

type Props = { points: HistoryPoint[]; range: HistoryRange; now: number };

export function LatencyChart({ points, range, now: clock }: Props) {
  // The shared clock ticks coarsely, so the newest point may be slightly ahead of it.
  const now = Math.max(clock, points[points.length - 1]?.at ?? clock);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [rootFontPx, setRootFontPx] = useState(16);
  const narrow = useIsNarrow();
  const clipId = `latency-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const { width, height } = size;
  // The tick labels follow the text-size setting, so the room for them has to follow as well.
  const scale = rootFontPx / 16;
  const margin = { top: 10, right: 12, bottom: 34 * scale, left: 46 * scale };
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
      setSize({ width: entry?.contentRect.width ?? 0, height: entry?.contentRect.height ?? 0 });
      setRootFontPx(Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const start = now - RANGE_MS[range];
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const plotHeight = Math.max(0, height - margin.top - margin.bottom);

  const model = useMemo(() => {
    const measured = points.filter((point) => point.avgMs !== null);
    const peakAvg = Math.max(0, ...measured.map((point) => point.avgMs ?? 0));
    const peakMax = Math.max(0, ...points.map((point) => point.maxMs ?? 0));
    // A single slow outlier would flatten the line: the band may reach at most twice the highest
    // average and is cut off above.
    const yMax = niceCeil(Math.max(peakAvg, Math.min(peakMax, peakAvg * 2)) * 1.08);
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

    const fx = (at: number) => x(at).toFixed(1);
    const fy = (ms: number) => y(ms).toFixed(1);
    const runs = segments.filter((segment) => segment.length > 1);
    const lines = runs.map((segment) => segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${fx(point.at)} ${fy(point.avgMs ?? 0)}`).join(''));
    // The band: along the slowest checks forward, along the fastest back.
    const bands = runs.map((segment) => {
      const top = segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${fx(point.at)} ${fy(point.maxMs ?? point.avgMs ?? 0)}`).join('');
      const bottom = [...segment]
        .reverse()
        .map((point) => `L${fx(point.at)} ${fy(point.minMs ?? point.avgMs ?? 0)}`)
        .join('');
      return `${top}${bottom}Z`;
    });
    const lonePoints = segments.filter((segment) => segment.length === 1).map((segment) => segment[0] as HistoryPoint);
    const downPoints = points.filter((point) => point.down > 0);
    const warnPoints = points.filter((point) => point.down === 0 && point.warn > 0);
    const lastMeasured = measured[measured.length - 1] ?? null;
    const average = measured.length > 0 ? measured.reduce((sum, point) => sum + (point.avgMs ?? 0), 0) / measured.length : null;
    const baseline = margin.top + plotHeight;

    return { yMax, x, y, lines, bands, lonePoints, downPoints, warnPoints, lastMeasured, baseline, peak: peakAvg, average };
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
    const next: Record<string, number> = { ArrowLeft: Math.max(0, current - 1), ArrowRight: Math.min(last, current + 1), Home: 0, End: last };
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
      : `Antwortzeit ${RANGE_TEXT[range]}: im Schnitt ${formatLatency(model.average)}, höchstens ${formatLatency(model.peak)}, ${marksSummary(model.downPoints.length, model.warnPoints.length)}. Mit den Pfeiltasten lassen sich einzelne Werte ansehen.`;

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
  const downTicks = thinTicks(model.downPoints.map((point) => model.x(point.at)), 5);
  const warnTicks = thinTicks(model.warnPoints.map((point) => model.x(point.at)), 5);
  const ready = width > 0 && plotHeight > 0;

  return (
    <div>
      <div
        ref={wrapRef}
        className="relative h-52 rounded-lg focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 focus-visible:ring-offset-2 sm:h-60 dark:focus-visible:ring-offset-gray-800"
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
        {ready && (
          <svg width={width} height={height} aria-hidden="true" className="block select-none">
            <defs>
              <clipPath id={clipId}>
                <rect x={margin.left} y={margin.top} width={plotWidth} height={plotHeight} />
              </clipPath>
            </defs>
            {points.length > 0 &&
              [0, model.yMax / 2, model.yMax].map((tick) => (
                <g key={tick}>
                  <line x1={margin.left} x2={width - margin.right} y1={model.y(tick)} y2={model.y(tick)} stroke="currentColor" className="text-gray-200 dark:text-gray-700" />
                  <text x={margin.left - 8} y={model.y(tick)} dy="0.32em" textAnchor="end" fill="currentColor" className="text-[11px] text-gray-500 tabular-nums dark:text-gray-400">
                    {formatNumber(tick)}
                  </text>
                </g>
              ))}
            <g clipPath={`url(#${clipId})`}>
              {model.bands.map((path, index) => (
                <path key={index} d={path} fill="currentColor" className="text-cerulean-100 dark:text-cerulean-900/60" />
              ))}
              {model.lines.map((path, index) => (
                <path
                  key={index}
                  d={path}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  className="text-cerulean-600 dark:text-cerulean-400"
                />
              ))}
            </g>
            {model.lonePoints.map((point) => (
              <circle key={point.at} cx={model.x(point.at)} cy={model.y(point.avgMs ?? 0)} r={2.5} fill="currentColor" className="text-cerulean-600 dark:text-cerulean-400" />
            ))}
            {warnTicks.map((x) => (
              <rect key={`w${x}`} x={x - 1.5} y={model.baseline + 4} width={3} height={MARK_BAND} rx={1} fill="currentColor" className="text-amber-500 dark:text-amber-400" />
            ))}
            {downTicks.map((x) => (
              <rect key={`d${x}`} x={x - 1.5} y={model.baseline + 4} width={3} height={MARK_BAND} rx={1} fill="currentColor" className="text-rose-500 dark:text-rose-400" />
            ))}
            {visibleXTicks.map((tick) => (
              <text key={tick} x={model.x(tick)} y={height - 4} textAnchor="middle" fill="currentColor" className="text-[11px] text-gray-500 tabular-nums dark:text-gray-400">
                {formatTick(tick, range)}
              </text>
            ))}
            {model.lastMeasured && !activePoint && (
              <circle
                cx={model.x(model.lastMeasured.at)}
                cy={model.y(model.lastMeasured.avgMs ?? 0)}
                r={4}
                fill="currentColor"
                strokeWidth={2}
                className="stroke-white text-cerulean-600 dark:stroke-gray-800 dark:text-cerulean-400"
              />
            )}
            {activePoint && (
              <>
                <line x1={tooltipX} x2={tooltipX} y1={margin.top} y2={model.baseline} stroke="currentColor" strokeDasharray="3 3" className="text-gray-400 dark:text-gray-500" />
                {activePoint.avgMs !== null && (
                  <circle
                    cx={tooltipX}
                    cy={model.y(activePoint.avgMs)}
                    r={4}
                    fill="currentColor"
                    strokeWidth={2}
                    className="stroke-white text-cerulean-600 dark:stroke-gray-800 dark:text-cerulean-400"
                  />
                )}
              </>
            )}
          </svg>
        )}

        {points.length === 0 && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-500 dark:text-gray-400">Noch keine Messwerte in diesem Zeitraum</p>
        )}

        {activePoint && (
          <div
            ref={tooltipRef}
            className="pointer-events-none absolute z-10 flex max-w-[min(16rem,100%)] flex-col rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs leading-snug text-gray-700 shadow-lg dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
            style={{ left: tooltipLeft, top: tooltipTop }}
          >
            <strong className="font-semibold text-gray-900 tabular-nums dark:text-white">{activePoint.avgMs === null ? 'Kein Messwert' : formatLatency(activePoint.avgMs)}</strong>
            {activePoint.minMs !== null && activePoint.maxMs !== null && activePoint.maxMs !== activePoint.minMs && (
              <span className="tabular-nums">
                {formatLatency(activePoint.minMs)} bis {formatLatency(activePoint.maxMs)}
              </span>
            )}
            {activePoint.down > 0 && <span className="text-rose-600 tabular-nums dark:text-rose-400">{plural(activePoint.down, 'Fehlschlag', 'Fehlschläge')}</span>}
            {activePoint.warn > 0 && <span className="text-amber-700 tabular-nums dark:text-amber-300">{plural(activePoint.warn, 'Warnung', 'Warnungen')}</span>}
            <span className="text-gray-500 dark:text-gray-400">{formatAbsolute(activePoint.at)}</span>
          </div>
        )}
      </div>

      <p className="sr-only" aria-live="polite">
        {liveText}
      </p>

      {points.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400" aria-label="Legende">
          <LegendItem sample="h-0.5 w-4 rounded-full bg-cerulean-600 dark:bg-cerulean-400">Ø Antwortzeit</LegendItem>
          <LegendItem sample="h-2.5 w-4 rounded-sm bg-cerulean-100 dark:bg-cerulean-900/60">schnellste bis langsamste Prüfung</LegendItem>
          {model.downPoints.length > 0 && <LegendItem sample="h-2.5 w-1 rounded-sm bg-rose-500 dark:bg-rose-400">Fehlschläge</LegendItem>}
          {model.warnPoints.length > 0 && <LegendItem sample="h-2.5 w-1 rounded-sm bg-amber-500 dark:bg-amber-400">Warnungen</LegendItem>}
        </ul>
      )}

      {points.length > 0 && (
        <details className="group mt-3">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded text-sm text-cerulean-700 hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 dark:text-cerulean-300 [&::-webkit-details-marker]:hidden">
            Werte als Tabelle
            <Icon name="chevron-down" className="h-4 w-4 transition-transform group-open:rotate-180" sw={2} />
          </summary>
          <div className="mt-2">
            <TableScroll>
              <table className="w-full text-left text-sm text-gray-900 tabular-nums dark:text-gray-100">
                <thead className="sticky top-0 border-b border-gray-200 bg-white text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400">
                  <tr>
                    <th scope="col" className="whitespace-nowrap px-3 py-2">
                      Zeit
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Ø
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Min.
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Max.
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Erfolg
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Warnung
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Fehlschlag
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/50">
                  {[...points].reverse().map((point) => (
                    <tr key={point.at}>
                      <td className="whitespace-nowrap px-3 py-1.5">{narrow ? formatShortDateTime(point.at) : formatAbsolute(point.at)}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right">{formatLatency(point.avgMs)}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right">{formatLatency(point.minMs)}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right">{formatLatency(point.maxMs)}</td>
                      <td className="px-3 py-1.5 text-right">{point.up}</td>
                      <td className={cx('px-3 py-1.5 text-right', point.warn > 0 && 'text-amber-700 dark:text-amber-300')}>{point.warn}</td>
                      <td className={cx('px-3 py-1.5 text-right', point.down > 0 && 'text-rose-600 dark:text-rose-400')}>{point.down}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </div>
        </details>
      )}
    </div>
  );
}

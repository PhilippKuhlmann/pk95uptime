import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Beat } from '../../../shared/api.ts';
import { formatLatency, formatRelative, formatShortDateTime } from '../lib/format.ts';

export const BEAT_LABEL: Record<Beat['status'], string> = {
  up: 'In Betrieb',
  warn: 'Warnung',
  pending: 'Fehlversuch',
  down: 'Ausfall',
};

/** The latest checks, padded with empty slots on the left so every strip is equally long. */
function slotsOf(beats: Beat[], count: number): { empty: number; shown: Beat[] } {
  const shown = beats.slice(-count);
  return { empty: count - shown.length, shown };
}

/** A key per check that stays the same while the strip moves along, so focus is not lost. */
function beatKeys(beats: Beat[]): string[] {
  const seen = new Map<number, number>();
  return beats.map((beat) => {
    const count = seen.get(beat.at) ?? 0;
    seen.set(beat.at, count + 1);
    return `${beat.at}-${count}`;
  });
}

/** Small strip for a list row. The row's text already says the state, so this is decoration. */
export function BeatsMini({ beats, count = 12 }: { beats: Beat[]; count?: number }) {
  const { empty, shown } = slotsOf(beats, count);
  const keys = beatKeys(shown);
  return (
    <span className="beats-mini" aria-hidden="true">
      {Array.from({ length: empty }, (_, index) => (
        <span key={`empty-${index}`} className="beat beat-empty" />
      ))}
      {shown.map((beat, index) => (
        <span key={keys[index]} className={`beat beat-${beat.status}`} />
      ))}
    </span>
  );
}

function beatText(beat: Beat): string {
  const parts = [`${formatShortDateTime(beat.at)} Uhr`, BEAT_LABEL[beat.status]];
  if (beat.latencyMs !== null) parts.push(formatLatency(beat.latencyMs));
  if (beat.message) parts.push(beat.message);
  return parts.join(', ');
}

/** Large strip for the detail page: every bar can be hovered, tapped or reached with the arrow keys. */
export function BeatsBar({ beats, count, name, now }: { beats: Beat[]; count: number; name: string; now: number }) {
  const { empty, shown } = slotsOf(beats, count);
  const keys = beatKeys(shown);
  const [active, setActive] = useState<number | null>(null);
  const [focusIndex, setFocusIndex] = useState(shown.length - 1);
  const trackRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();

  // A new check moves a full strip one place to the left; the highlight stays on the same check.
  const lastAt = shown.at(-1)?.at;
  const previousLastAt = useRef(lastAt);
  useEffect(() => {
    if (previousLastAt.current === lastAt) return;
    previousLastAt.current = lastAt;
    if (shown.length === count) {
      setActive((index) => (index === null ? null : Math.max(0, index - 1)));
      setFocusIndex((index) => Math.max(0, index - 1));
    } else {
      setFocusIndex((index) => (index < 0 ? shown.length - 1 : index));
    }
  }, [lastAt, shown.length, count]);

  const indexFromPointer = (clientX: number): number | null => {
    const track = trackRef.current;
    if (!track) return null;
    const rect = track.getBoundingClientRect();
    const slot = Math.floor(((clientX - rect.left) / rect.width) * count);
    const index = Math.min(shown.length - 1, slot - empty);
    return index < 0 ? null : index;
  };

  const onPointer = (event: PointerEvent<HTMLDivElement>) => setActive(indexFromPointer(event.clientX));

  const moveFocus = (next: number) => {
    const clamped = Math.min(shown.length - 1, Math.max(0, next));
    setFocusIndex(clamped);
    setActive(clamped);
    trackRef.current?.querySelectorAll('button')[clamped]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = {
      ArrowLeft: focusIndex - 1,
      ArrowRight: focusIndex + 1,
      Home: 0,
      End: shown.length - 1,
    };
    const next = moves[event.key];
    if (next !== undefined) {
      event.preventDefault();
      moveFocus(next);
    } else if (event.key === 'Escape') {
      setActive(null);
    }
  };

  // A tap keeps the tooltip open, and iOS does not move focus on a tap, so nothing else would close it.
  const hasActive = active !== null;
  useEffect(() => {
    if (!hasActive) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (!trackRef.current?.contains(event.target as Node)) setActive(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [hasActive]);

  if (shown.length === 0) return <p className="beats-none">Noch keine Prüfung.</p>;

  const activeBeat = active === null ? null : (shown[active] ?? null);
  const tooltipLeft = active === null ? 50 : ((empty + active + 0.5) / count) * 100;
  const failures = shown.filter((beat) => beat.status === 'down').length;
  const oldest = shown[0];

  return (
    <div className="beats">
      <div
        ref={trackRef}
        className="beats-track"
        role="group"
        aria-label={`Letzte ${shown.length} Prüfungen von ${name}, ${failures === 0 ? 'kein Ausfall' : `${failures} mit Ausfall`}`}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerLeave={(event) => {
          // Touch keeps the tooltip after lifting the finger, so a tap can actually be read.
          if (event.pointerType === 'mouse') setActive(null);
        }}
        onPointerCancel={() => setActive(null)}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setActive(null);
        }}
      >
        {Array.from({ length: empty }, (_, index) => (
          <span key={`empty-${index}`} className="beat beat-empty" />
        ))}
        {shown.map((beat, index) => (
          <button
            key={keys[index]}
            type="button"
            className={`beat beat-${beat.status}${active === index ? ' is-active' : ''}`}
            tabIndex={index === focusIndex ? 0 : -1}
            aria-label={beatText(beat)}
            aria-describedby={active === index ? tooltipId : undefined}
            onFocus={() => {
              setFocusIndex(index);
              setActive(index);
            }}
          />
        ))}
      </div>
      {activeBeat && (
        <div
          id={tooltipId}
          className="beat-tooltip"
          role="tooltip"
          data-edge={tooltipLeft < 18 ? 'start' : tooltipLeft > 82 ? 'end' : undefined}
          style={{ left: `${tooltipLeft}%` }}
        >
          <strong className={`beat-tooltip-status beat-tone-${activeBeat.status}`}>
            {BEAT_LABEL[activeBeat.status]}
            {activeBeat.latencyMs !== null && <span className="tabular"> · {formatLatency(activeBeat.latencyMs)}</span>}
          </strong>
          {activeBeat.message && <span className="beat-tooltip-message">{activeBeat.message}</span>}
          <span className="tabular">{formatShortDateTime(activeBeat.at)} Uhr</span>
        </div>
      )}
      <div className="beats-foot" aria-hidden="true">
        <span>{oldest ? formatRelative(oldest.at, now) : ''}</span>
        <span>Jetzt</span>
      </div>
    </div>
  );
}

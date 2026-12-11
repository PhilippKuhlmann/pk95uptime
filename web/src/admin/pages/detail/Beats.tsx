// The latest checks of a monitor as Core's strip of small bars: oldest left, one tooltip per bar,
// reachable with the arrow keys (one tab stop for the whole strip).

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Beat } from '../../../../../shared/api.ts';
import { cx } from '../../../kit/kit.tsx';
import { formatLatency, formatRelative, formatShortDateTime } from '../../../lib/format.ts';
import { useMediaQuery } from '../../../lib/hooks.ts';
import { BAR_TONES } from '../../status.tsx';

export const BEAT_LABEL: Record<Beat['status'], string> = {
  up: 'OK',
  warn: 'Warnung',
  pending: 'Fehlversuch',
  down: 'Ausfall',
};

const BEAT_TONES: Record<Beat['status'], string> = {
  up: BAR_TONES.up,
  warn: BAR_TONES.warn,
  down: BAR_TONES.down,
  // A failed attempt inside the retry budget: grey like "Ausstehend" in Core.
  pending: 'bg-gray-400 dark:bg-gray-500',
};

/** "Ausfall · 120 ms" (bold), the message, the time. */
function beatTip(beat: Beat): string {
  const head = beat.latencyMs === null ? BEAT_LABEL[beat.status] : `${BEAT_LABEL[beat.status]} · ${formatLatency(beat.latencyMs)}`;
  return [head, beat.message, `${formatShortDateTime(beat.at)} Uhr`].filter(Boolean).join('\n');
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

export function BeatsStrip({ beats, name, now }: { beats: Beat[]; name: string; now: number }) {
  // 60 checks from sm up, the latest 30 on a phone.
  const wide = useMediaQuery('(min-width: 40rem)');
  const count = wide ? 60 : 30;
  const shown = beats.slice(-count);
  const empty = count - shown.length;
  const keys = beatKeys(shown);
  const [focusIndex, setFocusIndex] = useState(shown.length - 1);
  const trackRef = useRef<HTMLDivElement>(null);

  // A new check moves a full strip one place to the left; the focus stays on the same check.
  const lastAt = shown.at(-1)?.at;
  const previousLastAt = useRef(lastAt);
  useEffect(() => {
    if (previousLastAt.current === lastAt) return;
    previousLastAt.current = lastAt;
    if (shown.length === count) setFocusIndex((index) => Math.max(0, index - 1));
    else setFocusIndex((index) => (index < 0 ? shown.length - 1 : index));
  }, [lastAt, shown.length, count]);

  if (shown.length === 0) return <p className="text-sm text-gray-500 dark:text-gray-400">Noch keine Prüfung.</p>;

  const index = Math.min(Math.max(0, focusIndex), shown.length - 1);

  const moveFocus = (next: number) => {
    const clamped = Math.min(shown.length - 1, Math.max(0, next));
    setFocusIndex(clamped);
    trackRef.current?.querySelectorAll<HTMLElement>('[data-beat]')[clamped]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: shown.length - 1 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    moveFocus(next);
  };

  const failures = shown.filter((beat) => beat.status === 'down').length;
  const oldest = shown[0];

  return (
    <div className="w-fit max-w-full">
      <div
        ref={trackRef}
        role="group"
        aria-label={`Letzte ${shown.length} Prüfungen von ${name}, ${failures === 0 ? 'kein Ausfall' : `${failures} mit Ausfall`}`}
        className="flex items-end gap-px"
        onKeyDown={onKeyDown}
      >
        {Array.from({ length: empty }, (_, slot) => (
          <span key={`empty-${slot}`} className={cx('h-5 w-1 shrink-0 rounded-sm', BAR_TONES.none)} aria-hidden="true" />
        ))}
        {shown.map((beat, position) => {
          const tip = beatTip(beat);
          return (
            <span
              key={keys[position]}
              data-beat
              role="img"
              tabIndex={position === index ? 0 : -1}
              aria-label={tip}
              data-tip={tip}
              onFocus={() => setFocusIndex(position)}
              className={cx(
                'h-5 w-1 shrink-0 rounded-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 focus-visible:ring-offset-1 dark:focus-visible:ring-offset-gray-800',
                BEAT_TONES[beat.status],
              )}
            />
          );
        })}
      </div>
      <div className="mt-1 flex justify-between gap-4 text-xs text-gray-500 dark:text-gray-400" aria-hidden="true">
        <span>{oldest ? formatRelative(oldest.at, now) : ''}</span>
        <span>Jetzt</span>
      </div>
    </div>
  );
}

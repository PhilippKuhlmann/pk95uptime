import type { MonitorStatus } from '../../../shared/api.ts';

export type StatusTone = 'is-up' | 'is-warn' | 'is-down' | 'is-idle';

export function statusTone(status: MonitorStatus): StatusTone {
  switch (status) {
    case 'up':
      return 'is-up';
    case 'warn':
      return 'is-warn';
    case 'down':
      return 'is-down';
    case 'pending':
    case 'paused':
      return 'is-idle';
  }
}

type Props = { status: MonitorStatus; size?: number };

/**
 * Each status has its own silhouette and glyph, not only its own colour, so it stays
 * readable with colour blindness, in grayscale and in forced-colours mode. The surrounding
 * text always names the status too; the symbol itself is hidden from assistive tech.
 */
export function StatusSymbol({ status, size = 18 }: Props) {
  return (
    <svg
      className={`status-symbol ${statusTone(status)}`}
      width={`${size / 16}rem`}
      height={`${size / 16}rem`}
      viewBox="0 0 20 20"
      aria-hidden="true"
    >
      {status === 'up' && (
        <>
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          <path
            d="m6 10.4 2.7 2.7L14 7.5"
            fill="none"
            stroke="var(--status-glyph)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {status === 'warn' && (
        <>
          <path
            d="M8.27 2.5a2 2 0 0 1 3.46 0l6.93 12a2 2 0 0 1-1.73 3H3.07a2 2 0 0 1-1.73-3Z"
            fill="currentColor"
          />
          <path
            d="M10 7v4.4"
            fill="none"
            stroke="var(--status-warn-glyph)"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="10" cy="14.4" r="1.15" fill="var(--status-warn-glyph)" />
        </>
      )}
      {status === 'down' && (
        <>
          <path
            d="M6.68 1h6.64a1.5 1.5 0 0 1 1.06.44l4.18 4.18c.28.28.44.66.44 1.06v6.64a1.5 1.5 0 0 1-.44 1.06l-4.18 4.18a1.5 1.5 0 0 1-1.06.44H6.68a1.5 1.5 0 0 1-1.06-.44l-4.18-4.18A1.5 1.5 0 0 1 1 13.32V6.68c0-.4.16-.78.44-1.06l4.18-4.18A1.5 1.5 0 0 1 6.68 1Z"
            fill="currentColor"
          />
          <path
            d="m6.8 6.8 6.4 6.4m0-6.4-6.4 6.4"
            fill="none"
            stroke="var(--status-glyph)"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      )}
      {status === 'pending' && (
        <>
          <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" />
          <path
            d="M10 5.6V10l2.8 1.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {status === 'paused' && (
        <>
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          <path d="M7.6 6.6v6.8m4.8-6.8v6.8" fill="none" stroke="var(--status-glyph)" strokeWidth="2.2" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

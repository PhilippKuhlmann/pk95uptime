import { formatAbsolute, formatRelative } from '../lib/format.ts';
import { useNow } from '../lib/hooks.ts';

/** German relative time with the absolute time as tooltip. */
export function RelTime({ at }: { at: number }) {
  const now = useNow();
  return (
    <time dateTime={new Date(at).toISOString()} title={formatAbsolute(at)}>
      {formatRelative(at, now)}
    </time>
  );
}

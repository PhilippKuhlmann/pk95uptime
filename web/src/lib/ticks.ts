/** Drops ticks closer than minGap to the one before, so a long failure run stays a row of ticks. */
export function thinTicks(positions: number[], minGap: number): number[] {
  const kept: number[] = [];
  for (const position of positions) {
    const previous = kept[kept.length - 1];
    if (previous === undefined || position - previous >= minGap) kept.push(position);
  }
  return kept;
}

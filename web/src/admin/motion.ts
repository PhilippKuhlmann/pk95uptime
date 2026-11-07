/** Critically damped by default. Bounce only follows a gesture that carried momentum. */
export const SPRING_DEFAULT = { type: 'spring', bounce: 0, duration: 0.38 } as const;
export const SPRING_FAST = { type: 'spring', bounce: 0, duration: 0.3 } as const;
export const SPRING_FLICK = { type: 'spring', bounce: 0.18, duration: 0.42 } as const;
export const FADE = { duration: 0.18, ease: 'linear' } as const;

/** Resting position of a flick, using the exponential decay of scroll deceleration. */
export function project(velocity: number, decelerationRate = 0.998): number {
  return ((velocity / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** Progressive resistance past a boundary. */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export type Sample = { value: number; time: number };

const VELOCITY_WINDOW_MS = 100;

export function pushSample(samples: Sample[], value: number, time: number): void {
  samples.push({ value, time });
  while (samples.length > 2 && time - (samples[0]?.time ?? time) > VELOCITY_WINDOW_MS) samples.shift();
}

/** Velocity in px/s across the recent window. A finger that paused before lifting has none. */
export function releaseVelocity(samples: Sample[], now: number): number {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last || last === first) return 0;
  if (now - last.time > 60) return 0;
  const elapsed = last.time - first.time;
  return elapsed > 0 ? ((last.value - first.value) / elapsed) * 1000 : 0;
}

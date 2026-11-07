// Minimal logger. Callers must never pass secrets; push tokens, session tokens and
// channel credentials stay out of the log. The one deliberate exception is the setup
// token, which has to reach the operator through the log (see docs/SPEC.md).

function stamp(): string {
  return new Date().toISOString();
}

export const log = {
  info(message: string): void {
    console.log(`${stamp()} INFO  ${message}`);
  },
  warn(message: string): void {
    console.warn(`${stamp()} WARN  ${message}`);
  },
  error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? `: ${err.message}` : '';
    console.error(`${stamp()} ERROR ${message}${detail}`);
  },
};

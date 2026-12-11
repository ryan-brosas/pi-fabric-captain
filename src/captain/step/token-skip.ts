/**
 * How a skipped token read's error starts: the source's last read for this mission still runs. A leaf
 * module with no imports, so the pure meter phase (`meter.ts`) and the token reader (`tokens.ts`, which
 * holds timers and per-process state) share it without importing each other.
 */
export const TOKEN_READ_SKIPPED = "skipped:";

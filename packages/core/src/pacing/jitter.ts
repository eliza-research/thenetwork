import { fnv1a, hash32, Rng } from "../rng.ts";

export const DEFAULT_QUIET_SPREAD_WINDOW_MS = 75 * 60_000;

// A non-finite parameter (NaN from a parsed config value, an infinite cap)
// must not turn into a NaN/Infinity delay: setTimeout would fire at once or
// never. Fall back to the same floors the finite clamps below already use,
// so every finite input keeps its exact previous delay.
const finiteFloor = (value: number, fallback: number): number =>
  Number.isFinite(value) ? Math.floor(value) : fallback;
const finiteOr = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

export function fullJitterDelayMs(
  seed: string | number,
  attempt: number,
  baseMs: number,
  maxMs: number,
): number {
  const safeBase = Math.max(1, finiteFloor(baseMs, 1));
  const safeMax = Math.max(safeBase, finiteFloor(maxMs, safeBase));
  const safeAttempt = Math.max(1, finiteFloor(attempt, 1));
  const ceiling = Math.min(safeMax, safeBase * 2 ** Math.min(safeAttempt - 1, 20));
  const rng = new Rng(hash32("full-jitter", seed, safeAttempt));
  return Math.floor(rng.next() * (ceiling + 1));
}

export function decorrelatedJitterDelayMs(
  seed: string | number,
  prevDelayMs: number,
  baseMs: number,
  maxMs: number,
  step = 1,
): number {
  const safeBase = Math.max(1, finiteFloor(baseMs, 1));
  const safeMax = Math.max(safeBase, finiteFloor(maxMs, safeBase));
  const safePrev = Math.max(safeBase, finiteFloor(prevDelayMs, safeBase));
  const high = Math.min(safeMax, safePrev * 3);
  const rng = new Rng(hash32("decorrelated-jitter", seed, safePrev, step));
  return safeBase + Math.floor(rng.next() * (high - safeBase + 1));
}

export function quietHoursSpreadOffsetMs(
  key: string,
  spreadWindowMs = DEFAULT_QUIET_SPREAD_WINDOW_MS,
): number {
  if (!Number.isFinite(spreadWindowMs) || spreadWindowMs <= 0) return 0;
  const windowSec = Math.floor(spreadWindowMs / 1000);
  if (windowSec <= 0) return fnv1a(key) % Math.max(1, Math.floor(spreadWindowMs));
  return (fnv1a(key) % (windowSec + 1)) * 1000;
}

export function applyQuietHoursSpread(
  nextAllowedMs: number,
  key: string,
  spreadWindowMs = DEFAULT_QUIET_SPREAD_WINDOW_MS,
): number {
  return nextAllowedMs + quietHoursSpreadOffsetMs(key, spreadWindowMs);
}

export function poissonSpacingMs(
  rng: Rng,
  meanIntervalMs: number,
  minFactor = 0.4,
  maxFactor = 2.5,
): number {
  const lo = Math.max(0.05, finiteOr(minFactor, 0.4));
  const hi = Math.max(lo, finiteOr(maxFactor, 2.5));
  // A finite-but-huge mean overflows the products below (1e308 * 2 is
  // Infinity), so cap the mean where safeMean * hi stays finite; the
  // spacing is then huge but never an Infinity delay.
  const safeMean = Math.min(Math.max(1, finiteOr(meanIntervalMs, 1)), Number.MAX_VALUE / hi);
  const draw = rng.next();
  const u = Math.min(1 - 1e-12, Math.max(1e-12, Number.isFinite(draw) ? draw : 0.5));
  const raw = -Math.log(1 - u) * safeMean;
  return Math.round(Math.max(safeMean * lo, Math.min(safeMean * hi, raw)));
}

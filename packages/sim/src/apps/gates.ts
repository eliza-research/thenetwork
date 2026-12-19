// A reported app-world gate. The app owns its threshold and scoring rules.
export interface GateResult { id: string; gate: string; value: string; pass: boolean }

/** No finite ratio means the run did not measure this comparison. */
export function minimumObservedRatio(ratios: number[]): number {
  // Fold instead of Math.min(...observed): spreading a large run's ratios
  // overflows the call stack / argument limit and throws instead of answering.
  let min = NaN;
  for (const ratio of ratios) {
    if (Number.isFinite(ratio) && (Number.isNaN(min) || ratio < min)) min = ratio;
  }
  return min;
}

// A reported app-world gate. The app owns its threshold and scoring rules.
export interface GateResult { id: string; gate: string; value: string; pass: boolean }

/** No finite ratio means the run did not measure this comparison. */
export function minimumObservedRatio(ratios: number[]): number {
  let min = Number.NaN;
  for (const ratio of ratios) {
    if (Number.isFinite(ratio) && (Number.isNaN(min) || ratio < min)) min = ratio;
  }
  return min;
}

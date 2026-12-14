/** Gini coefficient of non-negative values. Empty and all-zero populations have no inequality. */
export function gini(values: readonly number[]): number {
  // Only finite, non-negative values are a population: a negative, NaN or infinite entry
  // otherwise pushes the coefficient outside [0, 1] or to NaN. Scaling by the maximum
  // keeps huge finite values (e.g. 1e308) from overflowing the sum to Infinity.
  const sorted = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const n = sorted.length;
  const max = sorted[n - 1] ?? 0;
  if (!n || max === 0) return 0;
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    const v = sorted[i]! / max;
    sum += v;
    weighted += (2 * (i + 1) - n - 1) * v;
  }
  return weighted / (n * sum);
}

export { clamp01 } from "@thenetwork/core";

export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function medianOrNull(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function median(xs: readonly number[], empty = 0): number {
  const m = medianOrNull(xs);
  return m === null ? empty : m;
}

export function topShare(values: readonly number[], frac = 0.1): number {
  // Counts are finite and non-negative; anything else is not part of
  // the population (the same convention as gini in @thenetwork/core).
  // Scale by the maximum before summing so huge finite counts cannot
  // overflow the total to Infinity and collapse the share to 0
  // (or NaN when the top slice itself overflows).
  const xs = values
    .filter((x) => Number.isFinite(x) && x >= 0)
    .sort((a, b) => b - a);
  const max = xs[0];
  if (max === undefined || max === 0) return 0;
  const k = Math.min(xs.length, Math.max(1, Math.round(xs.length * frac)));
  let sum = 0;
  let top = 0;
  for (let i = 0; i < xs.length; i++) {
    const scaled = xs[i]! / max;
    sum += scaled;
    if (i < k) top += scaled;
  }
  return top / sum;
}

export function safeDiv(a: number, b: number): number {
  return b > 0 ? a / b : 0;
}

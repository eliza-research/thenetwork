/**
 * Deterministic evenly spaced sample of at most `k` items spanning the whole list.
 * Indexing by floor(i * length / k) keeps the tail in range; a fixed integer stride
 * (floor(length / k)) collapses to 1 whenever length < 2k and then only the first
 * k items are ever sampled, so the second half is never judged or audited.
 */
export function evenlySpacedSample<T>(items: readonly T[], k: number): T[] {
  if (!Number.isFinite(k) || k < 1) return [];
  const count = Math.min(Math.floor(k), items.length);
  return Array.from({ length: count }, (_, i) => items[Math.floor((i * items.length) / count)]!);
}

// Interval helpers (moved verbatim from world.ts). A leaf module.
export type Interval = [number, number];

export function validityIncludes({ validFrom, validTo }: { validFrom?: number; validTo?: number }, now: number): boolean {
  return (validFrom === undefined || validFrom <= now) && (validTo === undefined || now <= validTo);
}

const validInterval = (iv: Interval): boolean =>
  Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] >= iv[0];

export function union(ivs: Interval[]): Interval[] {
  const s = ivs.filter(validInterval).sort((a, b) => a[0] - b[0]);
  const out: Interval[] = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]); else out.push([iv[0], iv[1]]);
  }
  return out;
}
export function intersect(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [s1, e1] of a) for (const [s2, e2] of b) {
    const s = Math.max(s1, s2), e = Math.min(e1, e2);
    if (e > s) out.push([s, e]);
  }
  // Merge here instead of via union(): union drops non-finite intervals, so an
  // unbounded intersection ([0, Infinity] x [5, Infinity] = [5, Infinity])
  // vanished even though a one-sided unbounded intersection already worked.
  // Every entry above has e > s and no NaN endpoint, so only merging remains.
  out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
  const merged: Interval[] = [];
  for (const iv of out) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]); else merged.push([iv[0], iv[1]]);
  }
  return merged;
}
export function subtract(a: Interval[], [s, e]: Interval): Interval[] {
  const base = a.filter(validInterval);
  if (!validInterval([s, e]) || s === e) return base.map(([s1, e1]): Interval => [s1, e1]);
  const out: Interval[] = [];
  for (const [s1, e1] of base) {
    if (e <= s1 || s >= e1) { out.push([s1, e1]); continue; }
    if (s > s1) out.push([s1, s]);
    if (e < e1) out.push([e, e1]);
  }
  return out;
}


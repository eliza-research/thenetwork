import { describe, expect, test } from "vitest";
import { solveEigenTrust, solveSpringRank } from "../src/status.ts";

const ids = ["a", "b", "c"] as never[];

describe("status solvers with non-finite inputs", () => {
  test("an infinite SpringRank edge weight does not NaN every rank", () => {
    const r = solveSpringRank(ids, [
      { from: "a", to: "b", weight: Infinity },
      { from: "b", to: "c", weight: 1 },
    ] as never, new Map(), NaN);
    expect([...r.ranks.values()].every(Number.isFinite)).toBe(true);
    expect(Number.isFinite(r.residualNorm)).toBe(true);
  });
  test("duplicate ids produce one rank per member", () => {
    const r = solveSpringRank(["a", "a", "b"] as never[], [{ from: "a", to: "b", weight: 1 }] as never);
    expect(r.ranks.size).toBe(2);
  });
  test("a NaN EigenTrust seed weight keeps a finite distribution", () => {
    const t = solveEigenTrust(ids, [
      { from: "a", to: "b", weight: Infinity },
      { from: "b", to: "c", weight: 1 },
    ] as never, new Set(["a"] as never[]), NaN);
    const vals = [...t.values()];
    expect(vals.every(Number.isFinite)).toBe(true);
    expect(vals.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 6);
  });
});

describe("status solver iteration bounds", () => {
  const edges = [
    { from: "a", to: "b", weight: 1 },
    { from: "b", to: "c", weight: 1 },
  ] as never[];
  test("NaN EigenTrust iters fall back to the default instead of the raw seed distribution", () => {
    const fallback = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, Number.NaN);
    const explicit = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, 20);
    expect([...fallback]).toEqual([...explicit]);
    expect(fallback.get("c" as never)).toBeGreaterThan(0);
  });
  test("Infinity EigenTrust iters terminate at the cap", () => {
    const capped = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, Infinity);
    const vals = [...capped.values()];
    expect(vals.every(Number.isFinite)).toBe(true);
    expect(vals.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 6);
  });
  test("NaN SpringRank maxIters/tol fall back to the defaults instead of zero iterations", () => {
    const fallback = solveSpringRank(ids, edges, new Map(), 1.0, Number.NaN, Number.NaN);
    const explicit = solveSpringRank(ids, edges, new Map(), 1.0, 25, 1e-7);
    expect(fallback.iterations).toBeGreaterThan(0);
    expect([...fallback.ranks]).toEqual([...explicit.ranks]);
  });
  test("Infinity SpringRank maxIters with zero tol terminates", () => {
    const r = solveSpringRank(ids, edges, new Map(), 1.0, Infinity, 0);
    expect(r.iterations).toBeLessThanOrEqual(200);
    expect([...r.ranks.values()].every(Number.isFinite)).toBe(true);
  });
});

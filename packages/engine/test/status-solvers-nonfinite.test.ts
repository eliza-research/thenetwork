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

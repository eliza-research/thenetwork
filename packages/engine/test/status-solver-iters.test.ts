import { describe, expect, test } from "vitest";
import { solveEigenTrust, solveSpringRank } from "../src/status.ts";

const ids = ["a", "b", "c"] as never[];
const edges = [{ from: "a", to: "b", weight: 1 }, { from: "b", to: "c", weight: 1 }] as never;

describe("status solver iteration bounds", () => {
  test("Infinity EigenTrust iterations return instead of hanging", () => {
    const out = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, Number.POSITIVE_INFINITY);
    expect(out.size).toBe(3);
    expect([...out.values()].every(Number.isFinite)).toBe(true);
  });
  test("fractional iterations floor", () => {
    const a = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, 2.5);
    const b = solveEigenTrust(ids, edges, new Set(["a"] as never[]), 0.2, 2);
    expect([...a]).toEqual([...b]);
  });
  test("NaN SpringRank tolerance still solves", () => {
    const r = solveSpringRank(ids, edges, new Map(), 1, Number.POSITIVE_INFINITY, Number.NaN);
    expect(r.ranks.size).toBe(3);
    expect([...r.ranks.values()].every(Number.isFinite)).toBe(true);
  });
});

import { describe, expect, test } from "vitest";
import { solveEigenTrust, solveSpringRank } from "../src/status.ts";
const ids = ["a", "b", "c"] as never[];
const edges = [
  { from: "a", to: "b", weight: 0.4 },
  { from: "a", to: "c", weight: 0.4 },
  { from: "b", to: "a", weight: 0.4 },
] as never[];
describe("status solvers duplicate edges", () => {
  test("a duplicated edge changes nothing", () => {
    const dup = [...edges, edges[0], edges[0]] as never[];
    expect([...solveEigenTrust(ids, dup, new Set(["a"] as never[]))])
      .toEqual([...solveEigenTrust(ids, edges, new Set(["a"] as never[]))]);
    expect([...solveSpringRank(ids, dup).ranks]).toEqual([...solveSpringRank(ids, edges).ranks]);
  });
});

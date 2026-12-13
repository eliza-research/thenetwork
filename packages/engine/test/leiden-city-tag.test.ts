import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph, type CsrAdultGraph } from "../src/leiden.ts";

function edgeWeight(g: CsrAdultGraph, a: string, b: string): number | undefined {
  const u = g.idToIdx.get(a)!;
  const v = g.idToIdx.get(b)!;
  for (let p = g.rowPtr[u]!; p < g.rowPtr[u + 1]!; p++) if (g.colIdx[p] === v) return g.weights[p]!;
  return undefined;
}

describe("buildAdultCsrGraph city+tag grouping key", () => {
  test("a pipe in the city or tag does not merge two different groups", () => {
    const g = buildAdultCsrGraph(
      [
        { id: "a", age: 30, city: "a|b", desireTags: ["c"] },
        { id: "b", age: 30, city: "a", desireTags: ["b|c"] },
      ],
      new Map(), new Set(), new Set(),
    );
    expect(edgeWeight(g, "a", "b")).toBeUndefined();
    expect(g.totalEdgeWeight).toBe(0);
  });

  test("city and tag case/whitespace variants group together", () => {
    const g = buildAdultCsrGraph(
      [
        { id: "a", age: 30, city: " NYC ", desireTags: [" Hiking "] },
        { id: "b", age: 30, city: "nyc", desireTags: ["hiking"] },
      ],
      new Map(), new Set(), new Set(),
    );
    expect(edgeWeight(g, "a", "b")).toBeGreaterThan(0);
  });
});

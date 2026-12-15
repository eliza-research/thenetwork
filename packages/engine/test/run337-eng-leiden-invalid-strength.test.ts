import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph } from "../src/leiden.ts";

describe("eng-leiden-invalid-strength", () => {
  test("eng-leiden-invalid-strength", () => {
    const members = [{ id: "a", age: 30, city: "nyc", desireTags: [] }, { id: "b", age: 30, city: "nyc", desireTags: [] }] as never[];
    expect(buildAdultCsrGraph(members, new Map([["a", new Map([["b", NaN]])]]) as never, new Set(), new Set()).totalEdgeWeight).toBe(0);
    expect(buildAdultCsrGraph(members, new Map([["a", new Map([["b", -2]])]]) as never, new Set(), new Set()).totalEdgeWeight).toBe(0);
    expect(buildAdultCsrGraph(members, new Map([["a", new Map([["b", 0.5]])]]) as never, new Set(), new Set()).totalEdgeWeight).toBeCloseTo(0.5);
    expect(buildAdultCsrGraph(members, new Map([["a", new Map([["b", NaN]])], ["b", new Map([["a", 0.5]])]]) as never, new Set(), new Set()).totalEdgeWeight).toBeCloseTo(0.5);
  });
});

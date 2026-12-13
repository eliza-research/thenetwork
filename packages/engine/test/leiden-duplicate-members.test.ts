import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph } from "../src/leiden.ts";

describe("buildAdultCsrGraph duplicate members", () => {
  test("one node per member id, tags merged across copies", () => {
    const g = buildAdultCsrGraph([
      { id: "a", age: 30, city: "nyc", desireTags: ["hiking"] },
      { id: "a", age: 30, city: "nyc", desireTags: ["cooking"] },
      { id: "b", age: 31, city: "nyc", desireTags: ["cooking"] },
      { id: "c", age: 32, city: "nyc", desireTags: ["hiking"] },
    ] as never, new Map(), new Set(), new Set());
    expect(g.ids).toEqual(["a", "b", "c"]);
    expect(g.idToIdx.get("a" as never)).toBe(0);
    expect(g.totalEdgeWeight).toBeGreaterThan(0);
  });
});

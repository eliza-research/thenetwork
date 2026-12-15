import { describe, expect, test } from "vitest";
import { buildAdultCsrGraph } from "../src/leiden.ts";

describe("eng-leiden-duplicate-member", () => {
  test("eng-leiden-duplicate-member", () => {
    const g = buildAdultCsrGraph([{ id: "a", age: 30, city: "nyc", desireTags: ["hiking"] }, { id: "a", age: 30, city: "sf", desireTags: ["hiking"] }, { id: "b", age: 30, city: "nyc", desireTags: [] }] as never[], new Map(), new Set(), new Set());
    expect(g.ids).toEqual(["a", "b"]); expect(g.idToIdx.get("a" as never)).toBe(0);
  });
});

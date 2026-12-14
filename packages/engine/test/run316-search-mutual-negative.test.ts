import { describe, expect, test } from "vitest";
import { mutualEdges } from "../src/match/search.ts";

describe("search-mutual-negative", () => {
  test("search-mutual-negative", () => {
    const a = { id: "a" } as never; const b = { id: "b" } as never;
    expect(mutualEdges([{ profile: a, result: { kept: [{ profile: b, value: -5 }] } } as never])).toEqual([]);
  });
});

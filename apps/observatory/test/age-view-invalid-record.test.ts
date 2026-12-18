import { describe, expect, test } from "vitest";
import { ageView } from "../src/sources/real.ts";

describe("ageView invalid record age", () => {
  test("an unreadable record age reads as unknown, not adult", () => {
    for (const age of [NaN, -5, 999, Infinity]) {
      expect(ageView(age)).toEqual({ minor: true, ageUnknown: true });
    }
    expect(ageView(null)).toEqual({ minor: true, ageUnknown: true });
  });
  test("a readable record age keeps its reading", () => {
    expect(ageView(30)).toEqual({ minor: false });
    expect(ageView(16)).toEqual({ minor: true });
  });
});

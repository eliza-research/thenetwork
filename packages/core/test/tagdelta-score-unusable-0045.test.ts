import { describe, expect, test } from "vitest";
import { boundedTagDeltaPm } from "../src/tags/affinity.ts";

const affinity = (scorePm: number) => ({ scorePm, hasStructured: true, matchedTags: [] }) as never;

describe("boundedTagDeltaPm", () => {
  test("a NaN or negative score earns no delta", () => {
    expect(boundedTagDeltaPm(affinity(Number.NaN), "Friend")).toBe(0);
    expect(boundedTagDeltaPm(affinity(-500), "Friend")).toBe(0);
  });

  test("scores at and above the permille ceiling earn the lane cap", () => {
    expect(boundedTagDeltaPm(affinity(1000), "Friend")).toBe(120);
    expect(boundedTagDeltaPm(affinity(5000), "Friend")).toBe(120);
    expect(boundedTagDeltaPm(affinity(500), "Friend")).toBe(60);
  });
});

import { describe, expect, test } from "vitest";
import { MATCH_LANES } from "../src/packs/network/vectors.ts";

describe("MATCH_LANES freeze", () => {
  test("the lane list is frozen", () => {
    expect(Object.isFrozen(MATCH_LANES)).toBe(true);
    expect(() => (MATCH_LANES as string[]).push("Date")).toThrow();
    expect(MATCH_LANES).toContain("Friend");
    expect(MATCH_LANES).toContain("Exchange");
  });
});

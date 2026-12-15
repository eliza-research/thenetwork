import { describe, expect, test } from "vitest";
import { MATCH_LANES } from "../src/packs/network/vectors.ts";

describe("eng-match-lanes-frozen", () => {
  test("eng-match-lanes-frozen", () => {
    expect(Object.isFrozen(MATCH_LANES)).toBe(true);
    expect(MATCH_LANES).toContain("Friend"); expect(MATCH_LANES).toHaveLength(9);
  });
});

import { describe, expect, test } from "vitest";
import { withinMutualRadius } from "../src/dating-radius.ts";

describe("core-dating-radius-infinite-limit", () => {
  test("core-dating-radius-infinite-limit", () => {
    expect(withinMutualRadius(5000, 0, Number.POSITIVE_INFINITY, 6000)).toBe(false); expect(withinMutualRadius(5, 0, 10, Number.NaN)).toBe(false);
    expect(withinMutualRadius(5, 1, 10, 6)).toBe(true); expect(withinMutualRadius(5, 1, 10, 5)).toBe(false);
  });
});

import { describe, expect, test } from "vitest";
import { MATCHING_PINNED } from "./matching.ts";

describe("pinned matching plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(MATCHING_PINNED)).toBe(true);
  });
});

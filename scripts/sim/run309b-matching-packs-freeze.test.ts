import { describe, expect, test } from "vitest";
import { MATCHING_PACKS } from "./matching.ts";

describe("matching sim packs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(MATCHING_PACKS)).toBe(true);
  });
});

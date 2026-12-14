import { describe, expect, test } from "vitest";
import { DRAFT_MARKERS, PAGE_FILES, SITES } from "../sites.ts";

describe("app sites/page files/draft markers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SITES)).toBe(true);
    expect(Object.isFrozen(SITES[0])).toBe(true);
    expect(Object.isFrozen(PAGE_FILES)).toBe(true);
    expect(Object.isFrozen(DRAFT_MARKERS)).toBe(true);
  });
});

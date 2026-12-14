import { describe, expect, test } from "vitest";
import { AREAS, ZIPS } from "../src/apps/peon/skills.ts";

describe("peon areas/zips", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(AREAS)).toBe(true);
    expect(Object.isFrozen(AREAS.nyc)).toBe(true);
    expect(Object.isFrozen(ZIPS)).toBe(true);
    expect(Object.isFrozen(ZIPS.manhattan)).toBe(true);
  });
});

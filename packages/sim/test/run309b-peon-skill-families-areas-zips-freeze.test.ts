import { describe, expect, test } from "vitest";
import { AREAS, FAMILIES, ZIPS } from "../src/apps/peon/skills.ts";

describe("peon skill families/areas/zips", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FAMILIES)).toBe(true);
    expect(Object.isFrozen(FAMILIES[0])).toBe(true);
    expect(Object.isFrozen(AREAS)).toBe(true);
    expect(Object.isFrozen(AREAS.nyc)).toBe(true);
    expect(Object.isFrozen(ZIPS)).toBe(true);
    expect(Object.isFrozen(ZIPS.manhattan)).toBe(true);
  });
});

import { describe, expect, test } from "vitest";
import { AREA_CODES, BUSINESS_AREAS, NEIGHBORHOODS } from "./common.ts";

describe("synthetic neighborhoods/areas/area codes", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(NEIGHBORHOODS)).toBe(true);
    expect(Object.isFrozen(BUSINESS_AREAS)).toBe(true);
    expect(Object.isFrozen(AREA_CODES)).toBe(true);
  });
});

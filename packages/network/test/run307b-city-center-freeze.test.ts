import { describe, expect, test } from "vitest";
import { CITY_CENTER } from "../src/geo.ts";

describe("city centers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CITY_CENTER)).toBe(true);
  });
});

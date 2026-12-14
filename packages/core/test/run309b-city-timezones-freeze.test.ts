import { describe, expect, test } from "vitest";
import { CITY_TZ } from "../src/time.ts";

describe("launch city timezones", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CITY_TZ)).toBe(true);
  });
});

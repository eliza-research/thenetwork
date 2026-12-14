import { describe, expect, test } from "vitest";
import { CITY_TZ, DEFAULT_QUIET } from "../src/quiet-hours.ts";

describe("default quiet/city tz", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_QUIET)).toBe(true);
    expect(Object.isFrozen(CITY_TZ)).toBe(true);
  });
});

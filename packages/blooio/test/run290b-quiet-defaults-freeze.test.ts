import { describe, expect, it } from "vitest";
import { CITY_TZ, DEFAULT_QUIET } from "../src/quiet-hours.ts";
describe("quiet-hours defaults", () => {
  it("are frozen", () => {
    expect(Object.isFrozen(DEFAULT_QUIET)).toBe(true);
    expect(Object.isFrozen(CITY_TZ)).toBe(true);
    expect(DEFAULT_QUIET.startHour).toBe(21);
  });
});

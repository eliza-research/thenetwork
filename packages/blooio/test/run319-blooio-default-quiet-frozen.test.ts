import { describe, expect, test } from "vitest";
import { DEFAULT_QUIET, isQuietAt } from "../src/quiet-hours.ts";

describe("blooio-default-quiet-frozen", () => {
  test("blooio-default-quiet-frozen", () => {
    expect(Object.isFrozen(DEFAULT_QUIET)).toBe(true);
    expect(() => { (DEFAULT_QUIET as { startHour: number }).startHour = 0; }).toThrow();
    expect(DEFAULT_QUIET).toEqual({ startHour: 21, endHour: 9 });
  });
});

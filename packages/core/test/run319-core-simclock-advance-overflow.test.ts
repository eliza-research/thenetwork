import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";

describe("core-simclock-advance-overflow", () => {
  test("core-simclock-advance-overflow", () => {
    const c = new SimClock(1e308);
    expect(() => c.advance(1e308)).toThrow(/finite/);
    expect(c.now()).toBe(1e308);
    c.advance(1000); expect(c.now()).toBe(1e308 + 1000);
  });
});

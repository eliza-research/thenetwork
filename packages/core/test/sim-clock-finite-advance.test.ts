import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";

describe("SimClock advance", () => {
  test("an advance that overflows to Infinity is refused and time does not move", () => {
    const clock = new SimClock(0);
    clock.advance(1e308);
    expect(clock.now()).toBe(1e308);
    expect(() => clock.advance(1e308)).toThrow(/finite/);
    expect(clock.now()).toBe(1e308);
  });

  test("ordinary advances still move time", () => {
    const clock = new SimClock(1000);
    clock.advance(500);
    expect(clock.now()).toBe(1500);
  });
});

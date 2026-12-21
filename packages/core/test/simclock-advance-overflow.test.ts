import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";

describe("SimClock advance overflow", () => {
  test("an advance that would overflow is refused and the clock is unchanged", () => {
    const clock = new SimClock(0);
    clock.advance(1e308);
    expect(clock.now()).toBe(1e308);
    expect(() => clock.advance(1e308)).toThrow();
    expect(clock.now()).toBe(1e308);
  });
  test("ordinary advances and the backwards guard are unchanged", () => {
    const clock = new SimClock(1000);
    clock.advance(500);
    expect(clock.now()).toBe(1500);
    expect(() => clock.advance(-1)).toThrow("backwards");
    expect(clock.now()).toBe(1500);
  });
});

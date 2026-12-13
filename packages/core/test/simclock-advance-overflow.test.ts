import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";

describe("SimClock.advance overflow", () => {
  test("an advance that overflows to Infinity is refused and leaves the clock unchanged", () => {
    const start = Date.UTC(2026, 11, 13, 12, 0, 0);
    const clock = new SimClock(start);
    expect(() => clock.advance(Number.MAX_VALUE)).toThrow(/finite/);
    expect(clock.now()).toBe(start);
  });

  test("ordinary advances still move the clock forward", () => {
    const start = Date.UTC(2026, 11, 13, 12, 0, 0);
    const clock = new SimClock(start);
    clock.advance(60_000);
    expect(clock.now()).toBe(start + 60_000);
    clock.advance(0);
    expect(clock.now()).toBe(start + 60_000);
  });
});

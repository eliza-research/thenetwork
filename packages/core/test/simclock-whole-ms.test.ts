import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
describe("SimClock whole milliseconds", () => {
  test("fractional times refuse and whole times advance", () => {
    expect(() => new SimClock(1.5)).toThrow(/whole/);
    const clock = new SimClock(1_000);
    expect(() => clock.advance(0.5)).toThrow(/whole/);
    clock.advance(500);
    expect(clock.now()).toBe(1_500);
  });
});

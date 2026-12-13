import { describe, expect, it } from "vitest";
import { MockClockAdapter } from "../src/state.ts";
describe("MockClockAdapter invalid moves", () => {
  it("keeps reading the external clock after a refused set/advance", () => {
    let t = 1_000_000;
    const clock = new MockClockAdapter(0, { now: () => t });
    expect(() => clock.set(Number.NaN)).toThrow();
    expect(() => clock.advance(-1)).toThrow();
    t = 2_000_000;
    expect(clock.now()).toBe(2_000_000);
    clock.advance(500);
    expect(clock.now()).toBe(2_000_500);
  });
});

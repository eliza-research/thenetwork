import { describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { Scheduler } from "../src/scheduler.ts";

describe("Scheduler non-finite times", () => {
  it("refuses a NaN or infinite event time instead of poisoning the queue", () => {
    const s = new Scheduler(new SimClock(1000), { mode: "discrete" });
    expect(() => s.at(NaN, "x", null)).toThrow(RangeError);
    expect(() => s.after(Infinity, "x", null)).toThrow(RangeError);
    expect(s.queue.size).toBe(0);
  });
  it("refuses a non-finite run horizon and keeps the clock finite", async () => {
    const clock = new SimClock(1000);
    const s = new Scheduler(clock, { mode: "discrete" });
    await expect(s.runUntil(NaN)).rejects.toThrow(RangeError);
    expect(clock.now()).toBe(1000);
  });
});

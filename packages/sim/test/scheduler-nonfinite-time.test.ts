import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { Scheduler } from "../src/scheduler.ts";

describe("Scheduler non-finite times", () => {
  test("at/after refuse NaN and Infinity instead of losing the event mid-run", async () => {
    const clock = new SimClock(1000);
    const s = new Scheduler(clock, { mode: "discrete" });
    let ran = 0;
    s.on("x", () => { ran++; });
    expect(() => s.at(NaN, "x", {})).toThrow(RangeError);
    expect(() => s.at(Infinity, "x", {})).toThrow(RangeError);
    expect(() => s.after(NaN, "x", {})).toThrow(RangeError);
    expect(s.queue.size).toBe(0);
    s.at(1500, "x", {});
    await s.runUntil(2000);
    expect(ran).toBe(1);
    expect(clock.now()).toBe(2000);
  });
});

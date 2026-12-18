import { describe, expect, test } from "vitest";
import { EventQueue, Scheduler } from "../src/scheduler.ts";

const fakeClock = () => {
  let now = 1000;
  return { now: () => now, set: (t: number) => { now = t; } };
};

describe("scheduler non-finite times", () => {
  test("a NaN or infinite event time is refused, not queued", () => {
    const q = new EventQueue();
    expect(() => q.push(Number.NaN, "tick", null)).toThrow(RangeError);
    expect(() => q.push(Number.POSITIVE_INFINITY, "tick", null)).toThrow(RangeError);
    expect(q.size).toBe(0);
    q.push(2000, "tick", null);
    expect(q.peek()?.at).toBe(2000);
  });
  test("a non-finite horizon is refused and the clock is untouched", async () => {
    const clock = fakeClock();
    const scheduler = new Scheduler(clock as never, { mode: "discrete" });
    await expect(scheduler.runUntil(Number.NaN)).rejects.toThrow(RangeError);
    await expect(scheduler.runUntil(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    expect(clock.now()).toBe(1000);
  });
  test("finite events still run in time order", async () => {
    const clock = fakeClock();
    const scheduler = new Scheduler(clock as never, { mode: "discrete" });
    const seen: string[] = [];
    scheduler.on("tick", (ev) => { seen.push(String(ev.data)); });
    scheduler.at(3000, "tick", "late");
    scheduler.at(2000, "tick", "early");
    await scheduler.runUntil(4000);
    expect(seen).toEqual(["early", "late"]);
    expect(clock.now()).toBe(4000);
  });
});

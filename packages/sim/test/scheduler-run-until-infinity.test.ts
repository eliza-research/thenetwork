import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Scheduler } from "../src/scheduler.ts";

describe("scheduler runUntil horizons", () => {
  test("an infinite horizon drains the queue and leaves a usable clock", async () => {
    const clock = new SimClock(0);
    const scheduler = new Scheduler(clock, { mode: "discrete" });
    const seen: string[] = [];
    scheduler.on("tick", (ev) => { seen.push(ev.data as string); });
    scheduler.at(10, "tick", "a");
    scheduler.at(20, "tick", "b");
    await scheduler.runUntil(Infinity);
    expect(seen).toEqual(["a", "b"]);
    expect(clock.now()).toBe(20);
    scheduler.at(30, "tick", "c");
    await scheduler.runUntil(30);
    expect(seen).toEqual(["a", "b", "c"]);
  });

  test("a NaN horizon is refused before any event runs", async () => {
    const scheduler = new Scheduler(new SimClock(0), { mode: "discrete" });
    let ran = false;
    scheduler.on("tick", () => { ran = true; });
    scheduler.at(10, "tick", null);
    await expect(scheduler.runUntil(Number.NaN)).rejects.toThrow(RangeError);
    expect(ran).toBe(false);
  });
});

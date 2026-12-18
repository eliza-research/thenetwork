import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { EventQueue, Scheduler } from "../src/scheduler.ts";

describe("scheduler non-finite times", () => {
  test("a non-finite event time is refused where it is scheduled, not when it pops", async () => {
    const clock = new SimClock(1_000);
    const scheduler = new Scheduler(clock, { mode: "discrete" });
    const ran: string[] = [];
    scheduler.on("tick", () => ran.push("tick"));
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => scheduler.at(bad, "tick", null)).toThrow(RangeError);
      expect(() => scheduler.after(bad, "tick", null)).toThrow(RangeError);
      expect(() => new EventQueue().push(bad, "tick", null)).toThrow(RangeError);
      await expect(scheduler.runUntil(bad)).rejects.toThrow(RangeError);
    }
    expect(scheduler.queue.size).toBe(0);
    scheduler.at(2_000, "tick", null);
    scheduler.at(1_500, "tick", null);
    await scheduler.runUntil(1_600);
    expect(ran).toEqual(["tick"]);
    expect(clock.now()).toBe(1_600);
    await scheduler.runUntil(2_000);
    expect(ran).toEqual(["tick", "tick"]);
    expect(scheduler.processed).toBe(2);
  });
});

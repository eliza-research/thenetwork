import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts"; import { SimClock } from "@thenetwork/core";

describe("sim-scheduler-nan-until", () => {
  test("sim-scheduler-nan-until", async () => {
    const scheduler = new Scheduler(new SimClock(0), { mode: "discrete" });
    let ran = 0;
    scheduler.on("tick", () => { ran += 1; });
    scheduler.at(1000, "tick", null);
    await expect(scheduler.runUntil(Number.NaN)).rejects.toThrow(RangeError);
    expect(ran).toBe(0);
    await scheduler.runUntil(1000);
    expect(ran).toBe(1);
  });
});

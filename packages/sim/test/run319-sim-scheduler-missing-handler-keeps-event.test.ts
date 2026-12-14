import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts"; import { SimClock } from "@thenetwork/core";

describe("sim-scheduler-missing-handler-keeps-event", () => {
  test("sim-scheduler-missing-handler-keeps-event", () => {
    const s = new Scheduler(new SimClock(0), { mode: "discrete" }); s.at(10, "mystery", null);
    await expect(s.runUntil(20)).rejects.toThrow(/no handler/);
    expect(s.queue.size).toBe(1); expect(s.clock.now()).toBe(0);
  });
});

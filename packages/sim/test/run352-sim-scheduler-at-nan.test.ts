import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts";
import { SimClock } from "@thenetwork/core";

describe("sim-scheduler-at-nan", () => {
  test("sim-scheduler-at-nan", () => {
    { const s = new Scheduler(new SimClock(0), { mode: "discrete" }); expect(() => s.at(Number.NaN, "x", null)).toThrow(/finite/); expect(() => s.after(Number.POSITIVE_INFINITY, "x", null)).toThrow(/finite/); expect(s.queue.size).toBe(0); }
    { const s = new Scheduler(new SimClock(0), { mode: "discrete" }); s.at(1000, "x", null); expect(s.queue.size).toBe(1); }
  });
});

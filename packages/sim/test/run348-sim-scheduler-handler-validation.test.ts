import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts";

describe("sim-scheduler-handler-validation", () => {
  test("sim-scheduler-handler-validation", () => {
    { const clock = { now: () => 0, set: () => {} } as never; const scheduler = new Scheduler(clock, { mode: "discrete" }); expect(() => scheduler.on("tick", null as never)).toThrow(/must be a function/); expect(() => scheduler.on("  ", () => {})).toThrow(/non-blank/); }
    { const clock = { now: () => 0, set: () => {} } as never; const scheduler = new Scheduler(clock, { mode: "discrete" }); expect(() => scheduler.on("tick", () => {})).not.toThrow(); }
  });
  test("run349 follow-up", () => {
    const clock = { now: () => 0, set: () => {} } as never;
    const scheduler = new Scheduler(clock, { mode: "discrete" });
    expect(() => scheduler.on(123 as never, () => {})).toThrow(/non-blank string/);
  });
});

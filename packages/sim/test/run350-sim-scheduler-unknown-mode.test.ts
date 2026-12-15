import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts";

describe("sim-scheduler-unknown-mode", () => {
  test("sim-scheduler-unknown-mode", () => {
    { const clock = { now: () => 0 }; expect(() => new Scheduler(clock as never, { mode: "turbo" as never })).toThrow(/unknown scheduler mode/); }
    { const clock = { now: () => 0 }; expect(new Scheduler(clock as never, { mode: "discrete" }).queue.size).toBe(0); }
  });
});

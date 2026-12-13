import { describe, expect, test } from "vitest";
import { EventQueue, Scheduler } from "../src/scheduler.ts";
describe("scheduler finite times", () => {
  test("non-finite event times and bounds throw", async () => {
    const queue = new EventQueue();
    expect(() => queue.push(Number.NaN, "x", null)).toThrow(RangeError);
    expect(() => queue.push(Number.POSITIVE_INFINITY, "x", null)).toThrow(RangeError);
    queue.push(10, "x", null);
    queue.push(5, "y", null);
    expect(queue.pop()?.kind).toBe("y");
    const clock = { now: () => 0, set: () => {} } as never;
    const scheduler = new Scheduler(clock, { mode: "discrete" });
    await expect(scheduler.runUntil(Number.NaN)).rejects.toThrow(RangeError);
  });
});

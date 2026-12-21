import { describe, expect, test } from "vitest";
import { EventQueue, Scheduler } from "../src/scheduler.ts";

describe("EventQueue non-finite event time", () => {
  test("NaN and infinite event times are refused and never enter the heap", () => {
    const q = new EventQueue();
    expect(() => q.push(Number.NaN, "tick", null)).toThrow(RangeError);
    expect(() => q.push(Number.POSITIVE_INFINITY, "tick", null)).toThrow(RangeError);
    expect(() => q.push(Number.NEGATIVE_INFINITY, "tick", null)).toThrow(RangeError);
    expect(q.size).toBe(0);
  });
  test("the scheduler surfaces the same refusal through at/after", () => {
    const scheduler = new Scheduler({ now: () => 1000 } as never, { mode: "discrete" });
    expect(() => scheduler.at(Number.NaN, "tick", null)).toThrow(RangeError);
    expect(() => scheduler.after(Number.POSITIVE_INFINITY, "tick", null)).toThrow(RangeError);
    expect(scheduler.queue.size).toBe(0);
  });
  test("finite events still pop in (time, insertion) order", () => {
    const q = new EventQueue();
    q.push(30, "c", null);
    q.push(10, "a", null);
    q.push(10, "b", null);
    expect([q.pop()?.kind, q.pop()?.kind, q.pop()?.kind]).toEqual(["a", "b", "c"]);
  });
});

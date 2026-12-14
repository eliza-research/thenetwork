import { describe, expect, test } from "vitest";
import { EventQueue, Scheduler } from "../src/scheduler.ts";

describe("event queue times", () => {
  test("a non-finite event time is refused instead of poisoning the queue", () => {
    const queue = new EventQueue();
    expect(() => queue.push(Number.NaN, "bad", null)).toThrow(RangeError);
    expect(() => queue.push(Number.POSITIVE_INFINITY, "bad", null)).toThrow(RangeError);
    expect(queue.size).toBe(0);
  });

  test("finite events still pop in time order", async () => {
    const clock = { t: 0, now() { return this.t; }, set(t: number) { this.t = t; } };
    const scheduler = new Scheduler(clock as never, { mode: "discrete" });
    const seen: string[] = [];
    scheduler.on("hit", (event) => { seen.push(String(event.data)); });
    scheduler.at(20, "hit", "later");
    scheduler.at(10, "hit", "first");
    expect(() => scheduler.at(Number.NaN, "hit", "bad")).toThrow(RangeError);
    await scheduler.runUntil(30);
    expect(seen).toEqual(["first", "later"]);
    expect(clock.t).toBe(30);
  });
});

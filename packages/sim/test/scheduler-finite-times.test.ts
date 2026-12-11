import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { EventQueue, Scheduler } from "../src/scheduler.ts";

test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  "the event queue refuses a non-finite event time (%s) instead of breaking heap order",
  at => {
    const queue = new EventQueue();
    queue.push(10, "tick", null);
    expect(() => queue.push(at, "bad", null)).toThrowError(RangeError);
    expect(queue.size).toBe(1);
    expect(queue.peek()?.at).toBe(10);
  },
);

test("scheduling at or after a non-finite time is refused and queues nothing", () => {
  const scheduler = new Scheduler(new SimClock(1_000), { mode: "discrete" });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => scheduler.at(bad, "tick", null)).toThrowError(RangeError);
    expect(() => scheduler.after(bad, "tick", null)).toThrowError(RangeError);
  }
  expect(scheduler.queue.size).toBe(0);
});

test.each([Number.NaN, Number.POSITIVE_INFINITY])(
  "runUntil refuses a non-finite horizon (%s) before running any event",
  async until => {
    const clock = new SimClock(0);
    const scheduler = new Scheduler(clock, { mode: "discrete" });
    const ran: number[] = [];
    scheduler.on("tick", event => { ran.push(event.at); });
    scheduler.at(100, "tick", null);
    scheduler.at(200, "tick", null);
    await expect(scheduler.runUntil(until)).rejects.toThrowError(RangeError);
    expect(ran).toEqual([]);
    expect(scheduler.processed).toBe(0);
    expect(clock.now()).toBe(0);
    expect(scheduler.queue.size).toBe(2);
  },
);

test("finite times keep their order, horizon, and past-clamp behaviour", async () => {
  const clock = new SimClock(1_000);
  const scheduler = new Scheduler(clock, { mode: "discrete" });
  const ran: number[] = [];
  scheduler.on("tick", event => { ran.push(event.at); });
  scheduler.at(1_200, "tick", null);
  scheduler.at(500, "tick", null); // in the past: clamped to now, as before
  scheduler.after(100, "tick", null);
  await scheduler.runUntil(1_100);
  expect(ran).toEqual([1_000, 1_100]);
  expect(clock.now()).toBe(1_100);
  expect(scheduler.queue.size).toBe(1);
});

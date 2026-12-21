import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts";

describe("Scheduler concurrent runs", () => {
  test("a second runUntil while one is in flight is refused, and later runs still work", async () => {
    let now = 0;
    const clock = { now: () => now, set: (t: number) => { now = t; } };
    const scheduler = new Scheduler(clock as never, { mode: "discrete" });
    const seen: string[] = [];
    scheduler.on("tick", async ev => {
      await Promise.resolve();
      seen.push(ev.data as string);
    });
    scheduler.at(10, "tick", "a");
    scheduler.at(20, "tick", "b");

    const first = scheduler.runUntil(20);
    await expect(scheduler.runUntil(20)).rejects.toThrow("already running");
    await first;
    expect(seen).toEqual(["a", "b"]);
    expect(now).toBe(20);

    scheduler.at(30, "tick", "c");
    await scheduler.runUntil(30);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(now).toBe(30);
  });
});

import { describe, expect, test } from "vitest";
import { Scheduler } from "../src/scheduler.ts";

describe("sim-scheduler-rununtil-infinity", () => {
  test("sim-scheduler-rununtil-infinity", async () => {
    let now = 0; const clock = { now: () => now, set: (t: number) => { if (!Number.isFinite(t)) throw new Error("finite"); now = t; } }; const s = new Scheduler(clock as never, { mode: "discrete" }); let ran = 0; s.on("x", () => { ran++; }); s.at(100, "x", null); await s.runUntil(Number.POSITIVE_INFINITY); expect(ran).toBe(1); expect(now).toBe(100);
    await s.runUntil(500); expect(now).toBe(500);
  });
});

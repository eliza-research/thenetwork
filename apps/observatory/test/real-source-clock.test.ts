import { describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { RealSource } from "../src/sources/real.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";

describe("Observatory RealSource SimClock injection", () => {
  test("tracks injected SimClock instead of wall clock without database", () => {
    const startMs = Date.UTC(2026, 9, 10, 14, 0, 0);
    const clock = new SimClock(startMs);
    const src = new RealSource({ clock, app: "ntwrk", service: false });
    expect(src.state().clock.now).toBe(startMs);
    expect(src.state().clock.start).toBe(startMs);
    expect(src.state().clock.day).toBe(1);

    clock.advance(2 * DAY + 3 * HOUR);
    const next = src.state();
    expect(next.clock.now).toBe(startMs + 2 * DAY + 3 * HOUR);
    expect(next.clock.day).toBe(3);
  });

  test.skipIf(!pgAvailable)("loads Postgres state at simulated time when initialized with SimClock", async ({ onTestFinished }) => {
    const url = await migratedDb("obs_real_simclock");
    onTestFinished(() => dropDb(url));
    const startMs = Date.UTC(2026, 9, 10, 14, 0, 0);
    const clock = new SimClock(startMs);
    const src = new RealSource({ url, app: "ntwrk", clock, service: false, pollMs: 60_000, pushMs: 60_000 });
    onTestFinished(() => src.dispose());
    await src.init();
    expect(src.state().clock.now).toBe(startMs);
    clock.advance(5 * DAY);
    expect(src.state().clock.now).toBe(startMs + 5 * DAY);
    expect(src.state().clock.day).toBe(6);
  }, 60_000);
});

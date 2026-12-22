import { describe, expect, it } from "vitest";
import {
  assertQuietTransactionalDelivery,
  assertRestartDeferredDelivery,
  nyHour,
} from "../blocks/pipeline-love.ts";

describe("pipeline-love nyHour and quiet-hours gate hardening", () => {
  it("returns 0 (never 24) for midnight in America/New_York across EDT and EST", () => {
    // 2026-07-15 00:30 EDT = 04:30 UTC
    expect(nyHour(Date.UTC(2026, 6, 15, 4, 30))).toBe(0);
    // 2026-01-15 00:30 EST = 05:30 UTC
    expect(nyHour(Date.UTC(2026, 0, 15, 5, 30))).toBe(0);
    // 2026-07-15 09:00 EDT = 13:00 UTC
    expect(nyHour(Date.UTC(2026, 6, 15, 13, 0))).toBe(9);
    // 2026-07-15 21:00 EDT = 2026-07-16 01:00 UTC
    expect(nyHour(Date.UTC(2026, 6, 16, 1, 0))).toBe(21);
  });

  it("rejects 21:00 New York delivery in both quiet-hours gates while accepting 09:00-20:59", () => {
    // 2026-07-15 09:05 EDT = 13:05 UTC (in window)
    const morning = "2026-07-15T13:05:00.000Z";
    // 2026-07-15 21:00 EDT = 2026-07-16 01:00 UTC (evening quiet hours: >= 9 would pass, < 21 rejects)
    const evening21 = "2026-07-16T01:00:00.000Z";
    // 2026-07-15 00:30 EDT = 04:30 UTC (midnight quiet hours)
    const midnight = "2026-07-15T04:30:00.000Z";
    const restartCalls = [{ req: { idempotencyKey: "tn:love:restart:night" }, outcome: "delivered" }];

    expect(() =>
      assertQuietTransactionalDelivery({ queued: "deferred_quiet_hours", after: "delivered", sentAt: morning }),
    ).not.toThrow();
    expect(() =>
      assertQuietTransactionalDelivery({ queued: "deferred_quiet_hours", after: "delivered", sentAt: evening21 }),
    ).toThrow();
    expect(() =>
      assertQuietTransactionalDelivery({ queued: "deferred_quiet_hours", after: "delivered", sentAt: midnight }),
    ).toThrow();

    expect(() =>
      assertRestartDeferredDelivery({ before: "deferred_quiet_hours", after: "delivered", sentAt: morning }, restartCalls),
    ).not.toThrow();
    expect(() =>
      assertRestartDeferredDelivery({ before: "deferred_quiet_hours", after: "delivered", sentAt: evening21 }, restartCalls),
    ).toThrow();
    expect(() =>
      assertRestartDeferredDelivery({ before: "deferred_quiet_hours", after: "delivered", sentAt: midnight }, restartCalls),
    ).toThrow();
  });
});

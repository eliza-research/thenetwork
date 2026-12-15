import { describe, expect, test } from "vitest";
import { MultiSignalCircuitBreaker } from "../src/pacing/breaker.ts";

describe("core-breaker-nan-thresholds", () => {
  test("core-breaker-nan-thresholds", () => {
    { const b = new MultiSignalCircuitBreaker({ clock: { now: () => 0 }, scopeKey: "s", thresholds: { errorRateThreshold: Number.NaN, minErrorSamples: Number.NaN, consecutiveServerErrors: 100 } }); let snap = b.snapshot(); for (let i = 0; i < 10; i++) snap = b.recordDelivery({ ok: false, status: 500 }); expect(snap.state).toBe("open"); }
    { const b = new MultiSignalCircuitBreaker({ clock: { now: () => 0 }, scopeKey: "s" }); expect(b.recordDelivery({ ok: true }).state).toBe("closed"); }
  });
});

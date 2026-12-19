import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/index.ts";

describe("MultiSignalCircuitBreaker blocked waitMs", () => {
  test("an active safety signal past its cooldown does not report a zero wait", () => {
    const clock = new SimClock(1_000_000);
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:queue",
      thresholds: { baseCooldownMs: 60_000 },
    });
    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_full" });
    clock.advance(61_000);
    const check = breaker.canDispatch();
    expect(check.allowed).toBe(false);
    expect(check.waitMs).toBe(60_000);
  });

  test("a half-open probe near its timeout reports the remaining wait", () => {
    const clock = new SimClock(1_000_000);
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:probe",
      thresholds: { consecutiveServerErrors: 1, baseCooldownMs: 1000, halfOpenProbeTimeoutMs: 60_000 },
    });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(1000);
    expect(breaker.canDispatch().allowed).toBe(true);
    clock.advance(59_900);
    const check = breaker.canDispatch();
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("half_open_probe_in_flight");
    expect(check.waitMs).toBe(100);
  });
});

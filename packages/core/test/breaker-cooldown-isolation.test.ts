import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/breaker.ts";

describe("MultiSignalCircuitBreaker cooldown preservation", () => {
  test("activating and clearing queue_pressure during an active http_error cooldown does not close the breaker early", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:partners.ntwrk.party",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.snapshot().tripSignal).toBe("http_error");
    const originalCooldown = breaker.snapshot().cooldownUntilMs;

    clock.advance(5_000);
    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    clock.advance(5_000);
    const afterClear = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });

    expect(afterClear.state).toBe("open");
    expect(afterClear.tripSignal).toBe("http_error");
    expect(afterClear.cooldownUntilMs).toBe(originalCooldown);
    expect(breaker.canDispatch().allowed).toBe(false);
  });

  test("late in-flight 5xx responses while already open do not repeatedly escalate tripCount and cooldown", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "twilio:line-1",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000, maxCooldownMs: 900_000 },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.state).toBe("open");
    expect(firstOpen.tripCount).toBe(1);

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const afterLateErrors = breaker.snapshot();

    expect(afterLateErrors.tripCount).toBe(1);
    expect(afterLateErrors.cooldownUntilMs).toBe(firstOpen.cooldownUntilMs);
  });
});

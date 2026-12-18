import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/index.ts";

describe("MultiSignalCircuitBreaker with non-finite thresholds", () => {
  test("a NaN consecutiveServerErrors falls back to the default of 5 instead of never tripping", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:nan-consecutive",
      thresholds: { consecutiveServerErrors: Number.NaN },
    });

    for (let i = 0; i < 4; i++) breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.snapshot().state).toBe("closed");

    breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.snapshot().tripSignal).toBe("http_error");
  });

  test("a NaN errorRateThreshold falls back to the default rate instead of disabling the rate signal", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:nan-rate",
      thresholds: { errorRateThreshold: Number.NaN, minErrorSamples: 2 },
    });

    breaker.recordDelivery({ ok: false, status: 429 });
    const after = breaker.recordDelivery({ ok: false, status: 429 });
    expect(after.state).toBe("open");
    expect(after.tripReason).toBe("http_error_rate_exceeded");
  });

  test("a NaN baseCooldownMs falls back to the default cooldown instead of expiring immediately", () => {
    const start = Date.UTC(2026, 10, 30, 12, 0, 0);
    const clock = new SimClock(start);
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:nan-cooldown",
      thresholds: { consecutiveServerErrors: 1, baseCooldownMs: Number.NaN },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    const snap = breaker.snapshot();
    expect(snap.state).toBe("open");
    expect(snap.cooldownUntilMs).toBe(start + 60_000);

    const check = breaker.canDispatch();
    expect(check.allowed).toBe(false);
    expect(check.waitMs).toBe(60_000);
  });

  test("an Infinity minErrorSamples falls back to the default sample floor", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:infinite-samples",
      thresholds: {
        errorRateThreshold: 0.5,
        minErrorSamples: Number.POSITIVE_INFINITY,
        consecutiveServerErrors: 100,
      },
    });

    for (let i = 0; i < 9; i++) breaker.recordDelivery({ ok: false, status: 429 });
    expect(breaker.snapshot().state).toBe("closed");

    breaker.recordDelivery({ ok: false, status: 429 });
    expect(breaker.snapshot().state).toBe("open");
  });
});

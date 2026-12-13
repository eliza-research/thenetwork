import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/breaker.ts";

describe("circuit breaker non-finite inputs", () => {
  test("NaN thresholds fall back to defaults and the breaker still trips", () => {
    const clock = new SimClock(Date.UTC(2026, 0, 5, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "test",
      thresholds: { errorRateThreshold: NaN, minErrorSamples: NaN, baseCooldownMs: NaN, maxCooldownMs: Infinity },
    });
    for (let i = 0; i < 10; i++) breaker.recordDelivery({ ok: false, status: 429 });
    expect(breaker.snapshot().state).toBe("open");
    expect(Number.isFinite(breaker.canDispatch().waitMs)).toBe(true);
  });

  test("a restored NaN cooldown and NaN window counters do not poison dispatch", () => {
    const clock = new SimClock(Date.UTC(2026, 0, 5, 12, 0, 0));
    const base = new MultiSignalCircuitBreaker({ clock, scopeKey: "test" }).snapshot();
    const restored = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "test",
      initial: {
        ...base,
        state: "open",
        cooldownUntilMs: NaN,
        window: { attempts: NaN, errors: NaN, delivered: 0, hardBounces: 0, spamComplaints: 0, stops: 0 },
      },
    });
    expect(restored.snapshot().window.attempts).toBe(0);
    const check = restored.canDispatch();
    expect(Number.isFinite(check.waitMs)).toBe(true);
    expect(check.allowed).toBe(true);
  });
});

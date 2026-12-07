import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/index.ts";

function trippedBreaker(clock: SimClock) {
  const breaker = new MultiSignalCircuitBreaker({
    clock,
    scopeKey: "resend:probe-lease",
    thresholds: {
      consecutiveServerErrors: 2,
      baseCooldownMs: 30_000,
      halfOpenProbesRequired: 1,
      halfOpenProbeTimeoutMs: 5_000,
    },
  });
  breaker.recordDelivery({ ok: false, status: 503 });
  breaker.recordDelivery({ ok: false, status: 503 });
  expect(breaker.snapshot().state).toBe("open");
  clock.advance(30_000);
  return breaker;
}

describe("MultiSignalCircuitBreaker half-open probe lease", () => {
  test("a probe that is granted but never settled does not wedge the breaker", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.canDispatch().allowed).toBe(false);

    clock.advance(60_000);
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });

    const closed = breaker.recordDelivery({ ok: true, status: 200 });
    expect(closed.state).toBe("closed");
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed" });
  });

  test("a probe still inside its lease keeps the single-probe latch", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    clock.advance(4_999);
    expect(breaker.canDispatch()).toMatchObject({
      allowed: false,
      state: "half_open",
      reason: "half_open_probe_in_flight",
    });
  });

  test("a settled probe clears the lease so the next probe is granted at once", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:probe-lease-settled",
      thresholds: {
        consecutiveServerErrors: 2,
        baseCooldownMs: 30_000,
        halfOpenProbesRequired: 2,
        halfOpenProbeTimeoutMs: 5_000,
      },
    });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(30_000);

    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200 });
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200 });
    expect(breaker.snapshot().state).toBe("closed");
  });

  test("a restored pre-lease snapshot with an in-flight probe and no grant timestamp starts a fresh lease", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    const legacy = { ...breaker.snapshot(), halfOpenProbeGrantedAtMs: null };

    const restored = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:probe-lease-legacy",
      thresholds: {
        consecutiveServerErrors: 2,
        baseCooldownMs: 30_000,
        halfOpenProbesRequired: 1,
        halfOpenProbeTimeoutMs: 5_000,
      },
      initial: legacy,
    });
    expect(restored.snapshot().state).toBe("half_open");
    expect(restored.snapshot().halfOpenProbeInFlight).toBe(false);
    expect(restored.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
  });
});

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
    const probe = breaker.canDispatch();
    expect(probe).toMatchObject({ allowed: true, state: "half_open" });

    const closed = breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe.probeGrant });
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

    const first = breaker.canDispatch();
    expect(first).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200, probeGrant: first.probeGrant });
    const second = breaker.canDispatch();
    expect(second).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200, probeGrant: second.probeGrant });
    expect(breaker.snapshot().state).toBe("closed");
  });

  test("an expired probe that finishes after a replacement was granted does not settle the replacement", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    const first = breaker.canDispatch();
    expect(first).toMatchObject({ allowed: true, state: "half_open" });
    clock.advance(6_000);
    const replacement = breaker.canDispatch();
    expect(replacement).toMatchObject({ allowed: true, state: "half_open" });
    expect(replacement.probeGrant).not.toBe(first.probeGrant);

    const stale = breaker.recordDelivery({ ok: true, status: 200, probeGrant: first.probeGrant });
    expect(stale.state).toBe("half_open");
    expect(stale.halfOpenProbeInFlight).toBe(true);
    expect(stale.halfOpenSuccesses).toBe(0);

    const settled = breaker.recordDelivery({ ok: true, status: 200, probeGrant: replacement.probeGrant });
    expect(settled.state).toBe("closed");
  });

  test("an expired probe that fails after a replacement was granted does not trip the breaker", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    const first = breaker.canDispatch();
    expect(first).toMatchObject({ allowed: true, state: "half_open" });
    clock.advance(6_000);
    const replacement = breaker.canDispatch();
    expect(replacement).toMatchObject({ allowed: true, state: "half_open" });

    const stale = breaker.recordDelivery({ ok: false, status: 503, probeGrant: first.probeGrant });
    expect(stale.state).toBe("half_open");
    expect(stale.halfOpenProbeInFlight).toBe(true);
    expect(stale.halfOpenSuccesses).toBe(0);

    const settled = breaker.recordDelivery({ ok: true, status: 200, probeGrant: replacement.probeGrant });
    expect(settled.state).toBe("closed");
  });

  test("a duplicate completion of an already settled grant does not count twice", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:probe-lease-duplicate",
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

    const first = breaker.canDispatch();
    expect(first).toMatchObject({ allowed: true, state: "half_open" });
    const settledOnce = breaker.recordDelivery({ ok: true, status: 200, probeGrant: first.probeGrant });
    expect(settledOnce.state).toBe("half_open");
    expect(settledOnce.halfOpenSuccesses).toBe(1);
    expect(settledOnce.halfOpenProbeInFlight).toBe(false);

    const duplicate = breaker.recordDelivery({ ok: true, status: 200, probeGrant: first.probeGrant });
    expect(duplicate.state).toBe("half_open");
    expect(duplicate.halfOpenSuccesses).toBe(1);
    expect(duplicate.halfOpenProbeInFlight).toBe(false);

    const second = breaker.canDispatch();
    expect(second).toMatchObject({ allowed: true, state: "half_open" });
    const settled = breaker.recordDelivery({ ok: true, status: 200, probeGrant: second.probeGrant });
    expect(settled.state).toBe("closed");
  });

  test("a grant-less outcome during half_open does not settle the in-flight probe", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = trippedBreaker(clock);

    const probe = breaker.canDispatch();
    expect(probe).toMatchObject({ allowed: true, state: "half_open" });

    // A call dispatched while closed (no grant) completing now is not the probe:
    // neither its success nor its failure may clear the lease or move the state.
    const afterSuccess = breaker.recordDelivery({ ok: true, status: 200 });
    expect(afterSuccess.state).toBe("half_open");
    expect(afterSuccess.halfOpenProbeInFlight).toBe(true);
    expect(afterSuccess.halfOpenSuccesses).toBe(0);
    expect(breaker.canDispatch().allowed).toBe(false);

    const afterFailure = breaker.recordDelivery({ ok: false, status: 503 });
    expect(afterFailure.state).toBe("half_open");
    expect(afterFailure.halfOpenProbeInFlight).toBe(true);
    expect(breaker.canDispatch().allowed).toBe(false);

    const settled = breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe.probeGrant });
    expect(settled.state).toBe("closed");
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

import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker } from "../src/pacing/index.ts";

describe("MultiSignalCircuitBreaker recovery and safety-signal isolation", () => {
  test("clearing an inactive queue_pressure signal does not close an http_error-opened breaker", () => {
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

    const afterClear = breaker.recordSafetySignal({
      kind: "queue_pressure",
      active: false,
      reason: "backlog_normal",
    });
    expect(afterClear.state).toBe("open");
    expect(afterClear.tripSignal).toBe("http_error");
    expect(breaker.canDispatch().allowed).toBe(false);

    const qpBreaker = new MultiSignalCircuitBreaker({ clock, scopeKey: "resend:queue" });
    qpBreaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(qpBreaker.snapshot().state).toBe("open");
    const recovered = qpBreaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });
    expect(recovered.state).toBe("closed");
    expect(recovered.throttled).toBe(false);
  });

  test("closing after successful half-open probes clears throttled state", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "twilio:line-1",
      thresholds: {
        consecutiveServerErrors: 2,
        baseCooldownMs: 30_000,
        halfOpenProbesRequired: 2,
      },
    });

    breaker.recordDelivery({ ok: false, status: 502 });
    breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.snapshot().throttled).toBe(true);

    clock.advance(30_000);
    const probe1 = breaker.canDispatch();
    expect(probe1.state).toBe("half_open");
    breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe1.probeGrant });
    const probe2 = breaker.canDispatch();
    expect(probe2.state).toBe("half_open");
    const closed = breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe2.probeGrant });

    expect(closed.state).toBe("closed");
    expect(closed.throttled).toBe(false);
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed", throttled: false });
  });

  test("spam-complaint warn throttle clears once the rate falls back to the warn rate", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:complaint-warn",
      thresholds: { minComplaintSamples: 10, spamComplaintWarnRate: 0.05, spamComplaintOpenRate: 0.5 },
    });

    for (let i = 0; i < 9; i++) breaker.recordDelivery({ ok: true, status: 200 });
    const warned = breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(warned.state).toBe("closed");
    expect(warned.throttled).toBe(true);

    for (let i = 0; i < 9; i++) breaker.recordDelivery({ ok: true, status: 200 });
    const recovered = breaker.recordDelivery({ ok: true, status: 200 });
    expect(recovered.state).toBe("closed");
    expect(recovered.throttled).toBe(false);
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed", throttled: false });
  });

  test("half-open probes do not count non-ok 4xx or stopped deliveries as recovery successes", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "twilio:line-2",
      thresholds: {
        consecutiveServerErrors: 2,
        baseCooldownMs: 30_000,
        halfOpenProbesRequired: 1,
      },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(30_000);

    const probe400 = breaker.canDispatch();
    expect(probe400.state).toBe("half_open");
    const after400 = breaker.recordDelivery({ ok: false, status: 400, probeGrant: probe400.probeGrant });
    expect(after400.state).toBe("half_open");
    expect(after400.halfOpenSuccesses).toBe(0);

    const probeStop = breaker.canDispatch();
    expect(probeStop.state).toBe("half_open");
    const afterStop = breaker.recordDelivery({ ok: true, status: 200, stopped: true, probeGrant: probeStop.probeGrant });
    expect(afterStop.state).toBe("half_open");
    expect(afterStop.halfOpenSuccesses).toBe(0);

    const probeOk = breaker.canDispatch();
    expect(probeOk.state).toBe("half_open");
    const afterOk = breaker.recordDelivery({ ok: true, status: 200, probeGrant: probeOk.probeGrant });
    expect(afterOk.state).toBe("closed");
  });

  test.each([
    { name: "HTTP 503", outcome: { ok: false, status: 503 } },
    { name: "one hard bounce", outcome: { ok: true, status: 200, hardBounce: true } },
    { name: "one spam complaint", outcome: { ok: true, status: 200, spamComplaint: true } },
  ])("a below-threshold half-open $name backs off without requiring manual reset", ({ outcome }) => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12));
    const breaker = new MultiSignalCircuitBreaker({ clock, scopeKey: "resend:probe-retry",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 30_000 } });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(30_000);
    const probe = breaker.canDispatch();
    expect(probe).toMatchObject({ allowed: true, state: "half_open" });

    expect(breaker.recordDelivery({ ...outcome, probeGrant: probe.probeGrant })).toMatchObject({ state: "open", tripCount: 2, cooldownUntilMs: clock.now() + 60_000,
      tripReason: "half_open_probe_failed", tripSignal: "http_error", requiresManualReset: false });
    expect(breaker.canDispatch()).toMatchObject({ allowed: false, state: "open" });
    clock.advance(60_000);
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
  });

  test("a non-5xx answer between 5xx responses breaks the consecutive-5xx streak", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "twilio:line-3",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 30_000 },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.snapshot().consecutive5xx).toBe(1);
    const after400 = breaker.recordDelivery({ ok: false, status: 400 });
    expect(after400.state).toBe("closed");
    expect(after400.consecutive5xx).toBe(0);
    const after503 = breaker.recordDelivery({ ok: false, status: 503 });
    expect(after503.state).toBe("closed");
    expect(after503.consecutive5xx).toBe(1);
    const tripped = breaker.recordDelivery({ ok: false, status: 503 });
    expect(tripped.state).toBe("open");
    expect(tripped.tripReason).toBe("consecutive_5xx_2");

    const rateBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "twilio:line-4",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 30_000 },
    });
    rateBreaker.recordDelivery({ ok: false, status: 503 });
    const after429 = rateBreaker.recordDelivery({ ok: false, status: 429 });
    expect(after429.state).toBe("closed");
    expect(after429.consecutive5xx).toBe(0);
  });

  test("a repeated safety report of an already-active kind does not re-trip or extend the cooldown", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({ clock, scopeKey: "resend:queue-repeat", thresholds: { baseCooldownMs: 60_000 } });
    const first = breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_100" });
    expect(first.tripCount).toBe(1);
    clock.advance(30_000);
    const second = breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_120" });
    expect(second.tripCount).toBe(1);
    expect(second.cooldownUntilMs).toBe(first.cooldownUntilMs);
    expect(second.activeSafetySignals).toEqual(["queue_pressure:backlog_100", "queue_pressure:backlog_120"]);
    const recovered = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });
    expect(recovered.state).toBe("closed");
  });
});

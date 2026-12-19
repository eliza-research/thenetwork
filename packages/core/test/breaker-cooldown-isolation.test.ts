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

  test("queue_pressure toggling true then false during half_open does not bypass halfOpenProbesRequired", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:half-open-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000, halfOpenProbesRequired: 3 },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(60_000);
    const probe1 = breaker.canDispatch();
    expect(probe1).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe1.probeGrant });
    expect(breaker.snapshot().state).toBe("half_open");
    expect(breaker.snapshot().halfOpenSuccesses).toBe(1);

    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(breaker.canDispatch().allowed).toBe(false);
    const afterClear = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });

    expect(afterClear.state).toBe("half_open");
    expect(afterClear.tripSignal).toBe("http_error");
    expect(afterClear.halfOpenSuccesses).toBe(1);

    const probe2 = breaker.canDispatch();
    expect(probe2).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe2.probeGrant }).state).toBe("half_open");
    const probe3 = breaker.canDispatch();
    expect(probe3).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe3.probeGrant }).state).toBe("closed");
  });

  test.each(["open", "half_open"])("late hard bounces in %s require manual reset without re-tripping the outage", phase => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-bounce-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 48; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: true, status: 200, hardBounce: true });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.state).toBe("open");
    expect(firstOpen.tripSignal).toBe("http_error");
    expect(firstOpen.tripCount).toBe(1);
    expect(firstOpen.requiresManualReset).toBe(false);

    clock.advance(phase === "half_open" ? 60_000 : 10_000);
    if (phase === "half_open") expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    for (let i = 0; i < 3; i++) breaker.recordDelivery({ ok: true, status: 200, hardBounce: true });
    const afterLateBounces = breaker.snapshot();

    expect(afterLateBounces).toMatchObject({
      state: "open", openedAtMs: firstOpen.openedAtMs, tripCount: firstOpen.tripCount,
      cooldownUntilMs: firstOpen.cooldownUntilMs, tripSignal: "hard_bounce", tripReason: "hard_bounce_rate_exceeded",
      requiresManualReset: true, window: { hardBounces: 4 },
    });
    clock.advance(900_000);
    expect(breaker.canDispatch()).toMatchObject({ allowed: false, state: "open", reason: "hard_bounce_rate_exceeded" });
  });

  test.each(["open", "half_open"])("late spam complaints in %s require manual reset without re-tripping the outage", phase => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 97; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.tripCount).toBe(1);

    clock.advance(phase === "half_open" ? 60_000 : 10_000);
    if (phase === "half_open") expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    const afterLateComplaints = breaker.snapshot();

    expect(afterLateComplaints).toMatchObject({
      state: "open", openedAtMs: firstOpen.openedAtMs, tripCount: firstOpen.tripCount,
      cooldownUntilMs: firstOpen.cooldownUntilMs, tripSignal: "spam_complaint", tripReason: "spam_complaint_hard_ceiling",
      requiresManualReset: true, window: { spamComplaints: 2 },
    });
    clock.advance(900_000);
    expect(breaker.canDispatch()).toMatchObject({ allowed: false, state: "open", reason: "spam_complaint_hard_ceiling" });
  });

  test.each(["open", "half_open"])("late stops in %s retain the first manual reason and the original outage cooldown", phase => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-stop-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 17; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.tripCount).toBe(1);

    clock.advance(phase === "half_open" ? 60_000 : 10_000);
    if (phase === "half_open") expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200, stopped: true });
    clock.advance(10_000);
    breaker.recordDelivery({ ok: true, status: 200, stopped: true });
    const afterLateStop = breaker.snapshot();

    expect(afterLateStop).toMatchObject({
      state: "open", openedAtMs: firstOpen.openedAtMs, tripCount: firstOpen.tripCount,
      cooldownUntilMs: firstOpen.cooldownUntilMs, tripSignal: "stop_rate", tripReason: "stop_rate_500_bps",
      requiresManualReset: true, window: { stops: 2 },
    });
    clock.advance(900_000);
    expect(breaker.canDispatch()).toMatchObject({ allowed: false, state: "open", reason: "stop_rate_500_bps" });
  });

  test("queue_pressure toggling true then false after cooldown elapsed before canDispatch does not bypass half_open", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:post-cooldown-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000, halfOpenProbesRequired: 2 },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    clock.advance(65_000);
    expect(breaker.snapshot().state).toBe("open");

    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(breaker.canDispatch().allowed).toBe(false);
    const afterClear = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });

    expect(afterClear.state).toBe("open");
    expect(afterClear.tripSignal).toBe("http_error");
    const probe2 = breaker.canDispatch();
    expect(probe2).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe2.probeGrant }).state).toBe("half_open");
    const probe3 = breaker.canDispatch();
    expect(probe3).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe3.probeGrant }).state).toBe("closed");
  });

  test("repeating an active queue_pressure signal does not escalate, and clearing it resets tripCount", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:queue-repeat",
      thresholds: { baseCooldownMs: 60_000 },
    });

    const first = breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(first.tripCount).toBe(1);
    clock.advance(5_000);
    const repeated = breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(repeated.tripCount).toBe(1);
    expect(repeated.cooldownUntilMs).toBe(first.cooldownUntilMs);

    const cleared = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });
    expect(cleared.state).toBe("closed");
    expect(cleared.tripCount).toBe(0);

    const nextEpisode = breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(nextEpisode.tripCount).toBe(1);
    expect(nextEpisode.cooldownUntilMs).toBe(clock.now() + 60_000);
  });
});

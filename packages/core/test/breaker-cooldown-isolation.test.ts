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
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    breaker.recordDelivery({ ok: true, status: 200 });
    expect(breaker.snapshot().state).toBe("half_open");
    expect(breaker.snapshot().halfOpenSuccesses).toBe(1);

    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    expect(breaker.canDispatch().allowed).toBe(false);
    const afterClear = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });

    expect(afterClear.state).toBe("half_open");
    expect(afterClear.tripSignal).toBe("http_error");
    expect(afterClear.halfOpenSuccesses).toBe(1);

    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200 }).state).toBe("half_open");
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200 }).state).toBe("closed");
  });

  test("late hard bounces while already open do not escalate the http_error trip", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-bounce-isolation",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 48; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.state).toBe("open");
    expect(firstOpen.tripSignal).toBe("http_error");
    expect(firstOpen.tripCount).toBe(1);
    expect(firstOpen.requiresManualReset).toBe(false);

    for (let i = 0; i < 3; i++) breaker.recordDelivery({ ok: true, status: 200, hardBounce: true });
    const afterLateBounces = breaker.snapshot();

    expect(afterLateBounces.tripCount).toBe(1);
    expect(afterLateBounces.cooldownUntilMs).toBe(firstOpen.cooldownUntilMs);
    expect(afterLateBounces.tripSignal).toBe("http_error");
    expect(afterLateBounces.requiresManualReset).toBe(false);
  });

  test("late spam complaints while already open do not escalate the http_error trip", () => {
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

    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    const afterLateComplaints = breaker.snapshot();

    expect(afterLateComplaints.tripCount).toBe(1);
    expect(afterLateComplaints.cooldownUntilMs).toBe(firstOpen.cooldownUntilMs);
    expect(afterLateComplaints.tripSignal).toBe("http_error");
    expect(afterLateComplaints.requiresManualReset).toBe(false);
  });

  test("late stops while already open do not escalate the http_error trip", () => {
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

    breaker.recordDelivery({ ok: true, status: 200, stopped: true });
    const afterLateStop = breaker.snapshot();

    expect(afterLateStop.tripCount).toBe(1);
    expect(afterLateStop.cooldownUntilMs).toBe(firstOpen.cooldownUntilMs);
    expect(afterLateStop.tripSignal).toBe("http_error");
    expect(afterLateStop.requiresManualReset).toBe(false);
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
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200 }).state).toBe("half_open");
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
    expect(breaker.recordDelivery({ ok: true, status: 200 }).state).toBe("closed");
  });
});

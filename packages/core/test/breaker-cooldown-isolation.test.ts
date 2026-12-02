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

  test("a spam complaint recorded while open blocks dispatch until reset()", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-manual-reset",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 200; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.state).toBe("open");
    expect(firstOpen.tripSignal).toBe("http_error");
    expect(firstOpen.tripCount).toBe(1);
    expect(firstOpen.requiresManualReset).toBe(false);

    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    const afterComplaint = breaker.snapshot();
    expect(afterComplaint.tripCount).toBe(1);
    expect(afterComplaint.cooldownUntilMs).toBe(firstOpen.cooldownUntilMs);
    expect(afterComplaint.tripSignal).toBe("http_error");
    expect(afterComplaint.requiresManualReset).toBe(false);
    expect(afterComplaint.pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    const rehydrated = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-manual-reset",
      initial: afterComplaint,
    });
    expect(rehydrated.snapshot().pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    clock.advance(60_000);
    expect(breaker.canDispatch()).toMatchObject({
      allowed: false,
      state: "open",
      reason: "spam_complaint_hard_ceiling",
    });
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.snapshot().halfOpenSuccesses).toBe(0);

    clock.advance(60_000);
    expect(breaker.canDispatch().allowed).toBe(false);

    const afterReset = breaker.reset();
    expect(afterReset.state).toBe("closed");
    expect(afterReset.pendingManualReset).toBeNull();
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed" });
  });

  test("the breaker blocks the first canDispatch() after the cooldown when a breach is pending", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-blocks-first-dispatch",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 200; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(breaker.snapshot().pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    clock.advance(60_000);
    expect(breaker.canDispatch()).toMatchObject({
      allowed: false,
      state: "open",
      reason: "spam_complaint_hard_ceiling",
    });
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.snapshot().halfOpenSuccesses).toBe(0);
  });

  test("a breach latched while open survives time and further outcomes until reset()", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-survives-retry",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 200; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    const afterComplaint = breaker.snapshot();
    expect(afterComplaint.tripCount).toBe(1);
    expect(afterComplaint.pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    clock.advance(120_000);
    expect(breaker.canDispatch().allowed).toBe(false);

    for (let i = 0; i < 5; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    const afterMoreOutcomes = breaker.snapshot();
    expect(afterMoreOutcomes.tripCount).toBe(1);
    expect(afterMoreOutcomes.cooldownUntilMs).toBe(afterComplaint.cooldownUntilMs);
    expect(afterMoreOutcomes.requiresManualReset).toBe(false);
    expect(afterMoreOutcomes.pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });
    expect(breaker.canDispatch().allowed).toBe(false);

    const afterReset = breaker.reset();
    expect(afterReset.state).toBe("closed");
    expect(afterReset.pendingManualReset).toBeNull();
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed" });
  });

  test("a breach of each rate signal latches a pending manual reset while open", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));

    const bounceBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-bounce-latch",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });
    for (let i = 0; i < 48; i++) bounceBreaker.recordDelivery({ ok: true, status: 200 });
    bounceBreaker.recordDelivery({ ok: false, status: 503 });
    bounceBreaker.recordDelivery({ ok: false, status: 503 });
    for (let i = 0; i < 3; i++) bounceBreaker.recordDelivery({ ok: true, status: 200, hardBounce: true });
    const afterBounces = bounceBreaker.snapshot();
    expect(afterBounces.tripCount).toBe(1);
    expect(afterBounces.requiresManualReset).toBe(false);
    expect(afterBounces.pendingManualReset).toEqual({
      signal: "hard_bounce",
      reason: "hard_bounce_rate_exceeded",
    });

    const stopBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-stop-latch",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });
    for (let i = 0; i < 17; i++) stopBreaker.recordDelivery({ ok: true, status: 200 });
    stopBreaker.recordDelivery({ ok: false, status: 503 });
    stopBreaker.recordDelivery({ ok: false, status: 503 });
    stopBreaker.recordDelivery({ ok: true, status: 200, stopped: true });
    const afterStop = stopBreaker.snapshot();
    expect(afterStop.tripCount).toBe(1);
    expect(afterStop.requiresManualReset).toBe(false);
    expect(afterStop.pendingManualReset).toEqual({ signal: "stop_rate", reason: "stop_rate_500_bps" });
  });

  test("clearing queue_pressure after a latched breach keeps the breach until reset()", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-safety-close",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 200; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordSafetySignal({ kind: "queue_pressure", active: true, reason: "backlog_high" });
    const firstOpen = breaker.snapshot();
    expect(firstOpen.state).toBe("open");
    expect(firstOpen.tripSignal).toBe("queue_pressure");

    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(breaker.snapshot().pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    const afterClear = breaker.recordSafetySignal({ kind: "queue_pressure", active: false, reason: "backlog_normal" });
    expect(afterClear.state).toBe("open");
    expect(afterClear.tripSignal).toBe("queue_pressure");
    expect(afterClear.pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });
    expect(breaker.canDispatch()).toMatchObject({
      allowed: false,
      state: "open",
      reason: "spam_complaint_hard_ceiling",
    });

    clock.advance(60_000);
    expect(breaker.canDispatch().allowed).toBe(false);

    const afterReset = breaker.reset();
    expect(afterReset.state).toBe("closed");
    expect(afterReset.pendingManualReset).toBeNull();
    expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "closed" });
  });

  test("a manual safety trip while open consumes a pending manual-reset latch", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:late-complaint-manual-kill",
      thresholds: { consecutiveServerErrors: 2, baseCooldownMs: 60_000 },
    });

    for (let i = 0; i < 200; i++) breaker.recordDelivery({ ok: true, status: 200 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(breaker.snapshot().pendingManualReset).toEqual({
      signal: "spam_complaint",
      reason: "spam_complaint_hard_ceiling",
    });

    const afterKill = breaker.recordSafetySignal({ kind: "manual_kill", active: true, reason: "operator_stop" });
    expect(afterKill.state).toBe("open");
    expect(afterKill.requiresManualReset).toBe(true);
    expect(afterKill.tripSignal).toBe("manual_kill");
    expect(afterKill.pendingManualReset).toBeNull();
    expect(breaker.canDispatch().allowed).toBe(false);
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

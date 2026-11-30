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

    // Clearing an active queue_pressure signal that opened the breaker still closes it.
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
    expect(breaker.canDispatch().state).toBe("half_open");
    breaker.recordDelivery({ ok: true, status: 200 });
    expect(breaker.canDispatch().state).toBe("half_open");
    const closed = breaker.recordDelivery({ ok: true, status: 200 });

    expect(closed.state).toBe("closed");
    expect(closed.throttled).toBe(false);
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

    expect(breaker.canDispatch().state).toBe("half_open");
    const after400 = breaker.recordDelivery({ ok: false, status: 400 });
    expect(after400.state).toBe("half_open");
    expect(after400.halfOpenSuccesses).toBe(0);

    expect(breaker.canDispatch().state).toBe("half_open");
    const afterStop = breaker.recordDelivery({ ok: true, status: 200, stopped: true });
    expect(afterStop.state).toBe("half_open");
    expect(afterStop.halfOpenSuccesses).toBe(0);

    expect(breaker.canDispatch().state).toBe("half_open");
    const afterOk = breaker.recordDelivery({ ok: true, status: 200 });
    expect(afterOk.state).toBe("closed");
  });
});

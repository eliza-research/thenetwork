import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { MultiSignalCircuitBreaker, type BreakerSnapshot } from "../src/pacing/index.ts";

const corruptSnapshot = (): BreakerSnapshot => ({
  scopeKey: "resend:partners.ntwrk.party",
  state: "closed",
  openedAtMs: null,
  cooldownUntilMs: null,
  tripCount: Number.NaN,
  tripReason: null,
  tripSignal: null,
  requiresManualReset: false,
  throttled: false,
  consecutive5xx: -3,
  halfOpenSuccesses: Number.POSITIVE_INFINITY,
  halfOpenProbeInFlight: false,
  halfOpenProbeGrantedAtMs: null,
  halfOpenProbeGrant: null,
  activeSafetySignals: [],
  window: { attempts: Number.NaN, errors: -1, delivered: Number.NaN, hardBounces: -2, spamComplaints: Number.NaN, stops: -4 },
});

describe("MultiSignalCircuitBreaker restored counters", () => {
  test("NaN, infinite or negative restored counters read as zero, so the breaker still trips", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 19));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:partners.ntwrk.party",
      thresholds: { consecutiveServerErrors: 2 },
      initial: corruptSnapshot(),
    });
    expect(breaker.snapshot().window).toEqual({ attempts: 0, errors: 0, delivered: 0, hardBounces: 0, spamComplaints: 0, stops: 0 });
    expect(breaker.snapshot().tripCount).toBe(0);
    breaker.recordDelivery({ ok: false, status: 503 });
    const after = breaker.recordDelivery({ ok: false, status: 503 });
    expect(after.state).toBe("open");
    expect(after.tripSignal).toBe("http_error");
    expect(Number.isFinite(after.cooldownUntilMs)).toBe(true);
  });
});

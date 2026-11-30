import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController, parseRetryAfterHeader } from "../src/pacing/aimd.ts";

describe("AimdController and parseRetryAfterHeader guards", () => {
  test("rejects overflowing Retry-After seconds and non-HTTP-date garbage", () => {
    const now = Date.UTC(2026, 10, 30, 18, 0, 0);

    // Numeric delay that overflows seconds * 1000 to Infinity must be rejected.
    expect(parseRetryAfterHeader(`1${"0".repeat(306)}`, now)).toBeUndefined();

    // Non-HTTP-date strings that V8 Date.parse coerces into valid dates must be rejected.
    expect(parseRetryAfterHeader("-5", now)).toBeUndefined();
    expect(parseRetryAfterHeader("retry 2099", now)).toBeUndefined();
    expect(parseRetryAfterHeader("2099-01-01", now)).toBeUndefined();

    // Valid RFC 9110 IMF-fixdate and delay-seconds remain supported.
    expect(parseRetryAfterHeader(new Date(now + 45_000).toUTCString(), now)).toBe(45_000);
    expect(parseRetryAfterHeader("12.5", now)).toBe(12_500);
  });

  test("ignores non-finite retryAfterMs without discarding retryAfterHeader or bricking dispatch", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 8, initialConcurrency: 4 },
    });

    // NaN retryAfterMs must not poison Math.max and drop a valid retryAfterHeader.
    aimd.record({
      ok: false,
      status: 429,
      retryAfterMs: Number.NaN,
      retryAfterHeader: "15",
    });
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(15_000);

    // Infinity retryAfterMs must not permanently lock out dispatch.
    aimd.record({
      ok: false,
      status: 503,
      retryAfterMs: Number.POSITIVE_INFINITY,
    });
    expect(Number.isFinite(aimd.snapshot().nextAllowedAtMs)).toBe(true);
    clock.advance(15_000);
    expect(aimd.canDispatch().allowed).toBe(true);
  });

  test("guards non-finite initial snapshot timestamps in constructor", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 4 },
      initial: {
        nextAllowedAtMs: Number.NaN,
        lastUpdatedAtMs: Number.POSITIVE_INFINITY,
      },
    });
    expect(aimd.canDispatch().allowed).toBe(true);
    expect(aimd.canDispatch().waitMs).toBe(0);
    expect(aimd.snapshot().lastUpdatedAtMs).toBe(clock.now());
  });
});

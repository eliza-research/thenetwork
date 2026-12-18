import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController, MAX_RETRY_AFTER_MS, parseRetryAfterHeader } from "../src/pacing/aimd.ts";

describe("AimdController and parseRetryAfterHeader guards", () => {
  test("rejects overflowing Retry-After seconds and non-HTTP-date garbage", () => {
    const now = Date.UTC(2026, 10, 30, 18, 0, 0);

    expect(parseRetryAfterHeader(`1${"0".repeat(306)}`, now)).toBeUndefined();
    expect(parseRetryAfterHeader("-5", now)).toBeUndefined();
    expect(parseRetryAfterHeader("retry 2099", now)).toBeUndefined();
    expect(parseRetryAfterHeader("2099-01-01", now)).toBeUndefined();
    expect(parseRetryAfterHeader("10", Number.NaN)).toBeUndefined();

    expect(parseRetryAfterHeader(new Date(now + 45_000).toUTCString(), now)).toBe(45_000);
    expect(parseRetryAfterHeader("Monday, 30-Nov-26 18:00:45 GMT", now)).toBe(45_000);
    expect(parseRetryAfterHeader("Mon Nov 30 18:00:45 2026", now)).toBe(45_000);
    expect(parseRetryAfterHeader("Tue Dec  1 18:00:45 2026", Date.UTC(2026, 11, 1, 18, 0, 0))).toBe(45_000);
    expect(parseRetryAfterHeader("12.5", now)).toBe(12_500);
  });

  test("caps large finite Retry-After delays and far-future HTTP-dates to MAX_RETRY_AFTER_MS", () => {
    const now = Date.UTC(2026, 10, 30, 18, 0, 0);

    expect(MAX_RETRY_AFTER_MS).toBe(900_000);
    expect(parseRetryAfterHeader("99999999999", now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterHeader("Thu, 01 Jan 2099 00:00:00 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterHeader("Mon, 30 Nov 2026 17:59:00 GMT", now)).toBe(0);
  });

  test("AimdController bounds 429 Retry-After backoff and ignores malformed headers", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 8, initialConcurrency: 4 },
    });

    aimd.record({ ok: false, status: 429, retryAfterHeader: "retry 2099" });
    expect(aimd.canDispatch().allowed).toBe(true);
    expect(aimd.canDispatch().waitMs).toBe(0);

    aimd.record({ ok: false, status: 429, retryAfterHeader: `1${"0".repeat(306)}` });
    expect(aimd.canDispatch().allowed).toBe(true);
    expect(aimd.canDispatch().waitMs).toBe(0);

    aimd.record({ ok: false, status: 429, retryAfterHeader: "99999999999" });
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(MAX_RETRY_AFTER_MS);

    clock.advance(MAX_RETRY_AFTER_MS);
    expect(aimd.canDispatch().allowed).toBe(true);

    aimd.record({ ok: false, status: 429, retryAfterHeader: "Thu, 01 Jan 2099 00:00:00 GMT" });
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(MAX_RETRY_AFTER_MS);

    clock.advance(MAX_RETRY_AFTER_MS);
    expect(aimd.canDispatch().allowed).toBe(true);
  });

  test("caps a direct retryAfterMs like the header path and ignores a non-finite one", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 8, initialConcurrency: 4 },
    });

    aimd.record({ ok: false, status: 429, retryAfterMs: Number.POSITIVE_INFINITY });
    expect(aimd.canDispatch().allowed).toBe(true);
    expect(aimd.canDispatch().waitMs).toBe(0);

    aimd.record({ ok: false, status: 429, retryAfterMs: 999_999_999 });
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(MAX_RETRY_AFTER_MS);
  });

  test("a rolled-over HTTP-date does not delay dispatch", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 6, 9));
    const aimd = new AimdController({ clock, config: { maxConcurrency: 8 } });
    aimd.record({ ok: false, status: 429, retryAfterHeader: "Sun, 31 Feb 2027 09:00:00 GMT" });
    expect(aimd.canDispatch().waitMs).toBe(0);

    const now = Date.UTC(2026, 11, 6, 9);
    expect(parseRetryAfterHeader("Sunday, 31-Feb-27 09:00:00 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Sun Feb 31 09:00:00 2027", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Sun, 06 Dec 2026 24:00:00 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Tue, 29 Feb 2028 09:00:00 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
  });

  test("caps a far-future rateLimitResetAtMs at MAX_RETRY_AFTER_MS and honours one inside the cap", () => {
    const now = Date.UTC(2026, 10, 30, 18, 0, 0);
    const clock = new SimClock(now);
    const aimd = new AimdController({ clock, config: { maxConcurrency: 8 } });

    aimd.record({ ok: false, status: 429, rateLimitRemaining: 0, rateLimitResetAtMs: Date.UTC(2099, 0, 1) });
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(MAX_RETRY_AFTER_MS);

    const near = new AimdController({ clock, config: { maxConcurrency: 8 } });
    near.record({ ok: false, status: 429, rateLimitRemaining: 0, rateLimitResetAtMs: now + 60_000 });
    expect(near.canDispatch().waitMs).toBe(60_000);
  });
});

describe("AimdController healthy streak", () => {
  test("a client error breaks the streak without shrinking concurrency", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 15, 0, 0, 0));
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 8, initialConcurrency: 2 },
    });
    for (let i = 0; i < 9; i++) aimd.record({ ok: true, status: 200 });
    aimd.record({ ok: false, status: 400 });
    for (let i = 0; i < 9; i++) aimd.record({ ok: true, status: 200 });
    // 18 healthy responses with a 400 in the middle: no increase yet.
    expect(aimd.snapshot().concurrency).toBe(2);
    expect(aimd.snapshot().healthyStreak).toBe(9);
    aimd.record({ ok: true, status: 200 });
    expect(aimd.snapshot().concurrency).toBe(3);
  });
});

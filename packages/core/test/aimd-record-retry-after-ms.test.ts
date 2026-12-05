import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController, MAX_RETRY_AFTER_MS } from "../src/pacing/aimd.ts";

describe("AimdController.record retryAfterMs guards", () => {
  test("preserves retryAfterHeader when feedback.retryAfterMs is NaN", () => {
    const clock = new SimClock(10_000);
    const controller = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 4 },
    });

    controller.record({
      ok: false,
      status: 429,
      retryAfterMs: Number.NaN,
      retryAfterHeader: "30",
    });

    expect(controller.canDispatch()).toMatchObject({
      allowed: false,
      waitMs: 30_000,
    });
  });

  test("ignores non-finite and negative retryAfterMs and caps large finite values to MAX_RETRY_AFTER_MS", () => {
    const clock = new SimClock(50_000);
    const controller = new AimdController({
      clock,
      config: { minConcurrency: 1, maxConcurrency: 4 },
    });

    controller.record({
      ok: false,
      status: 429,
      retryAfterMs: Number.POSITIVE_INFINITY,
    });
    expect(controller.canDispatch()).toMatchObject({
      allowed: true,
      waitMs: 0,
    });

    controller.record({
      ok: false,
      status: 429,
      retryAfterMs: -5_000,
    });
    expect(controller.canDispatch()).toMatchObject({
      allowed: true,
      waitMs: 0,
    });

    controller.record({
      ok: false,
      status: 429,
      retryAfterMs: MAX_RETRY_AFTER_MS * 10,
    });
    expect(controller.canDispatch()).toMatchObject({
      allowed: false,
      waitMs: MAX_RETRY_AFTER_MS,
    });
  });
});

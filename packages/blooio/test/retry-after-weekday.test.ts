import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

describe("BlooioClient Retry-After HTTP-date weekday", () => {
  // 6 Dec 2026 is a Sunday. A header naming another weekday is not a valid
  // HTTP-date, so it must not turn a 429 into a scheduled retry.
  const nowMs = Date.UTC(2026, 11, 6, 9, 0, 0);
  const sendWith = async (retryAfter: string) => {
    const client = new BlooioClient({
      apiKey: "test-key",
      clock: new SimClock(nowMs),
      fetch: async () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": retryAfter },
      }),
    });
    return client.send({ to: "+12125550101", text: "hi", idempotencyKey: `retry-after-weekday-${retryAfter}` })
      .catch((e: unknown) => e);
  };

  test("a weekday that contradicts the date is refused in every HTTP-date form", async () => {
    for (const retryAfter of [
      "Mon, 06 Dec 2026 09:02:00 GMT",
      "Monday, 06-Dec-26 09:02:00 GMT",
      "Mon Dec  6 09:02:00 2026",
    ]) {
      const err = await sendWith(retryAfter);
      expect(err).toBeInstanceOf(ChannelSendError);
      if (err instanceof ChannelSendError) {
        expect(err.failure).toBe("blocked");
        expect(err.retryAfterMs).toBeUndefined();
      }
    }
  });

  test("the matching weekday still schedules the retry", async () => {
    for (const retryAfter of [
      "Sun, 06 Dec 2026 09:02:00 GMT",
      "Sunday, 06-Dec-26 09:02:00 GMT",
      "Sun Dec  6 09:02:00 2026",
    ]) {
      const err = await sendWith(retryAfter);
      expect(err).toBeInstanceOf(ChannelSendError);
      if (err instanceof ChannelSendError) {
        expect(err.failure).toBe("retryable");
        expect(err.retryAfterMs).toBe(120_000);
      }
    }
  });
});

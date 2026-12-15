import { describe, expect, test } from "vitest";
import { BlooioClient, classifyFailure } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

// 408 Request Timeout means the provider (or a proxy in front of it) gave up
// waiting for the request; the send may never have been processed. The queue
// retries a "retryable" failure with the same idempotency key, so a replay
// cannot text the person twice. Classifying 408 as "invalid" instead ends
// the row as a terminal error and the message is silently dropped. The LLM
// client in packages/core already treats 408 as retryable for the same
// reason.
describe("BlooioClient 408 handling", () => {
  test("a 408 send failure is retryable, not terminal", async () => {
    const client = new BlooioClient({
      apiKey: "test-key",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "request_timeout", message: "timed out" } }), {
          status: 408,
          headers: { "content-type": "application/json" },
        }),
    });
    const err = await client
      .send({ to: "+12125550101", text: "hi", idempotencyKey: "timeout-1" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    if (err instanceof ChannelSendError) {
      expect(err.failure).toBe("retryable");
      expect(err.status).toBe(408);
    }
  });

  test("genuinely invalid requests stay terminal", () => {
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(404, undefined)).toBe("invalid");
    expect(classifyFailure(422, undefined)).toBe("invalid");
    expect(classifyFailure(408, undefined)).toBe("retryable");
    // Provider safety codes still win over the status-based class.
    expect(classifyFailure(408, "conversation_awaiting_reply")).toBe("await_recipient");
    expect(classifyFailure(408, "safety_reply_only")).toBe("blocked");
  });
});

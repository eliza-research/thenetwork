import { describe, expect, test } from "vitest";
import { BlooioClient, classifyFailure } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

// 408 Request Timeout and 425 Too Early are transient: the request was not
// accepted as-is, but resending later can succeed (the send carries an
// idempotency key, so the queue retry cannot double-send). Classifying them
// "invalid" makes the outbound queue fail the message terminally instead of
// scheduling a retry. The rest of the repo already treats 408 as retryable
// (core llm.ts RETRYABLE_STATUS, platform photos.ts).
describe("BlooioClient transient HTTP statuses", () => {
  test("408 and 425 classify as retryable, terminal 4xx stay invalid", () => {
    expect(classifyFailure(408, undefined)).toBe("retryable");
    expect(classifyFailure(425, undefined)).toBe("retryable");
    expect(classifyFailure(400, undefined)).toBe("invalid");
    expect(classifyFailure(422, undefined)).toBe("invalid");
  });

  test("a 408 send response throws a retryable ChannelSendError", async () => {
    const client = new BlooioClient({
      apiKey: "test-key",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "request_timeout", message: "timed out" } }), {
          status: 408,
          headers: { "content-type": "application/json" },
        }),
    });
    const err = await client
      .send({ to: "+12125550101", text: "hi", idempotencyKey: "transient-408" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    if (err instanceof ChannelSendError) {
      expect(err.failure).toBe("retryable");
      expect(err.status).toBe(408);
    }
  });
});

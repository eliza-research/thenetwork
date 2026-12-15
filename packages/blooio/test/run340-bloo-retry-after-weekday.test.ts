import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-retry-after-weekday", () => {
  test("bloo-retry-after-weekday", async () => {
    const sendWithRetryAfter = async (value: string) => { const client = new BlooioClient({ apiKey: "k", clock: { now: () => Date.parse("2025-01-01T00:00:00Z") }, fetch: async () => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": value } }) } as never); try { await client.send({ to: "+12125550102", text: "hi", idempotencyKey: "k1" }); return "sent"; } catch (e) { return (e as { failure: string }).failure; } };
    expect(await sendWithRetryAfter("Mon, 01 Jan 2025 01:00:00 GMT")).toBe("blocked");
    expect(await sendWithRetryAfter("Wed, 01 Jan 2025 01:00:00 GMT")).toBe("retryable");
  });
});

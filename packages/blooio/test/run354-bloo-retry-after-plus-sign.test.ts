import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-retry-after-plus-sign", () => {
  test("bloo-retry-after-plus-sign", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: (async () => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": "+5" } })) as never });
    await expect(client.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" })).rejects.toMatchObject({ retryAfterMs: 5000 });
  });
});

import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-media-https", () => {
  test("bloo-client-media-https", async () => {
    let calls = 0;
    const client = new BlooioClient({ apiKey: "k", fetch: (async () => { calls += 1; return new Response(JSON.stringify({ id: "m1", chat_id: "c1", status: "queued" }), { status: 200, headers: { "content-type": "application/json" } }); }) as never });
    await expect(client.send({ to: "+12125550101", mediaUrls: ["http://example.com/a.jpg"], idempotencyKey: "k1" } as never)).rejects.toMatchObject({ kind: "invalid" });
    await expect(client.send({ to: "+12125550101", mediaUrls: ["https://user:pass@example.com/a.jpg"], idempotencyKey: "k2" } as never)).rejects.toMatchObject({ kind: "invalid" });
    expect(calls).toBe(0);
  });
});

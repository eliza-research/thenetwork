import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-idempotency-padded", () => {
  test("bloo-idempotency-padded", async () => {
    let seen = "";
    const fetchFn = async (_url: string, init: any) => { seen = init.headers["Idempotency-Key"]; return new Response(JSON.stringify({ id: "m1", status: "queued" }), { status: 200, headers: { "content-type": "application/json" } }); };
    const client = new BlooioClient({ apiKey: "k", fetch: fetchFn } as never);
    await client.send({ to: "+15551111111", text: "hi", idempotencyKey: " key-1 " });
    expect(seen).toBe("key-1");
    await client.send({ to: "+15551111111", text: "hi", idempotencyKey: "\u200Bkey-1\u200B" });
    expect(seen).toBe("key-1");
    await expect(client.send({ to: "+15551111111", text: "hi", idempotencyKey: "\u200B\u2060" })).rejects.toThrow(/idempotencyKey is required/);
  });
});

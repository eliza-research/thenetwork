import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-idempotency-control-chars", () => {
  test("bloo-idempotency-control-chars", async () => {
    let calls = 0; const c = new BlooioClient({ apiKey: "k", fetch: async () => { calls++; return new Response("{}", { status: 200 }); } }); const err = await c.send({ to: "+12125550101", text: "hi", idempotencyKey: "a\nb" }).catch(e => e); expect(err.failure).toBe("invalid"); expect(calls).toBe(0);
    const ok = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: { id: "m1", status: "sent" } }), { status: 201, headers: { "content-type": "application/json" } }) }); await expect(ok.send({ to: "+12125550101", text: "hi", idempotencyKey: "tn:row-1" })).resolves.toMatchObject({ providerMessageId: "m1" });
  });
});

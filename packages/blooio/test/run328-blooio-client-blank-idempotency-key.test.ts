import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-blank-idempotency-key", () => {
  test("blooio-client-blank-idempotency-key", async () => {
    let called = false; const client = new BlooioClient({ apiKey: "k", fetch: async () => { called = true; return new Response("{}"); } }); await expect(client.send({ to: "+12125550101", text: "hi", idempotencyKey: "   " })).rejects.toThrow("idempotencyKey is required"); expect(called).toBe(false);
    const client2 = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ id: "m1", status: "sent" })) }); await expect(client2.send({ to: "+12125550101", text: "hi", idempotencyKey: "key-1" })).resolves.toMatchObject({ providerMessageId: "m1" });
  });
});

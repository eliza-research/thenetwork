import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-blank-attachment", () => {
  test("bloo-send-blank-attachment", async () => {
    let calls = 0; const client = new BlooioClient({ apiKey: "k", fetch: async () => { calls++; return new Response(JSON.stringify({ data: { id: "m1", status: "queued" } }), { status: 201 }); } }); await expect(client.send({ to: "+12125550101", text: "", mediaUrls: ["  "], idempotencyKey: "k1" })).rejects.toThrow(/blank/); expect(calls).toBe(0);
    const receipt = await client.send({ to: "+12125550101", text: "", mediaUrls: [" https://example.com/a.jpg "], idempotencyKey: "k2" }); expect(receipt.providerMessageId).toBe("m1");
  });
});

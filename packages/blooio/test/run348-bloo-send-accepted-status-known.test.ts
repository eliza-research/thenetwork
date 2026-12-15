import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-accepted-status-known", () => {
  test("bloo-send-accepted-status-known", async () => {
    const client = new BlooioClient({ apiKey: "k", requireKnownSendStatus: true, fetch: async () => new Response(JSON.stringify({ data: { id: "m1", chat_id: "c1", status: "accepted" } }), { status: 201 }) } as never);
    const receipt = await client.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1" });
    expect(receipt.providerMessageId).toBe("m1");
    expect(receipt.status).toBe("queued");
  });
  test("run349 follow-up", async () => {
    for (const status of ["pending", " Accepted "]) {
      const client = new BlooioClient({ apiKey: "k", requireKnownSendStatus: true, fetch: async () => new Response(JSON.stringify({ data: { id: "m1", chat_id: "c1", status } }), { status: 201 }) } as never);
      const receipt = await client.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1" });
      expect(receipt.status).toBe("queued");
    }
  });
});

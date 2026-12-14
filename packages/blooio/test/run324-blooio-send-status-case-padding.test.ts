import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-send-status-case-padding", () => {
  test("blooio-send-status-case-padding", async () => {
    const fetch = async () => new Response(JSON.stringify({ id: "m1", status: " Sent " }), { status: 201 }); const client = new BlooioClient({ apiKey: "k", fetch, requireKnownSendStatus: true } as never); await expect(client.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1" } as never)).resolves.toMatchObject({ providerMessageId: "m1", status: "sent" });
    const fetch2 = async () => new Response(JSON.stringify({ id: "m2", status: "mystery" }), { status: 201 }); const client2 = new BlooioClient({ apiKey: "k", fetch: fetch2, requireKnownSendStatus: true } as never); await expect(client2.send({ to: "+15551234567", text: "hi", idempotencyKey: "k2" } as never)).rejects.toThrow("without a known status");
  });
});

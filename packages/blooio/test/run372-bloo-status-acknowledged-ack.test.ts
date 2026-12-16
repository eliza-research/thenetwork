import { describe, expect, test } from "vitest";
import { BlooioClient, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-acknowledged-ack", () => {
  test("bloo-status-acknowledged-ack", () => {
    expect(toStatus("acknowledged", "queued")).toBe("delivered");
    expect(toStatus("ack", "queued")).toBe("delivered");
    expect(toStatus("delivered", "queued")).toBe("delivered");
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.acknowledged", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("delivered");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.acknowledged", message_id: "m1" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("delivered");
  });
  test("strict receipt accepts the alias status", async () => {
    const client = new BlooioClient({ apiKey: "k", requireKnownSendStatus: true, fetch: async () => new Response(JSON.stringify({ data: { id: "m1", status: "acknowledged" } }), { status: 201, headers: { "content-type": "application/json" } }) });
    await expect(client.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" })).resolves.toMatchObject({ status: "delivered" });
  });
});

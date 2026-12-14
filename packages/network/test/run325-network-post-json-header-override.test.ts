import { describe, expect, test } from "vitest";
import { TwilioSmsRcsAdapter } from "../src/transport/adapters.ts";

describe("network-post-json-header-override", () => {
  test("network-post-json-header-override", async () => {
    let sent: Record<string, string> = {}; const fetchImpl = async (_url: string, init: { headers: Record<string, string> }) => { sent = init.headers; return new Response(JSON.stringify({ ok: true, message: { id: "m1" } }), { status: 200 }); }; const adapter = new TwilioSmsRcsAdapter({ baseUrl: "https://x.example.com", mode: "sms", fetchImpl: fetchImpl as never, headers: { "Idempotency-Key": "evil", "Content-Type": "text/plain", authorization: "Bearer x" } }); await adapter.send({ message: { idempotencyKey: "k1", personId: "p1", brand: "ntwrk", recipient: "+15551234567", text: "hi" }, senderPool: { brand: "ntwrk", phoneNumber: "+15550000000", campaignId: "c1", rcsAgentId: "r1" }, atMs: 1 } as never); expect(sent["idempotency-key"]).toBe("k1:twilio_sms"); expect(Object.keys(sent).some(k => k.toLowerCase() === "idempotency-key" && sent[k] === "evil")).toBe(false);
    expect(sent.authorization).toBe("Bearer x"); expect(sent["content-type"]).toBe("application/json");
  });
});

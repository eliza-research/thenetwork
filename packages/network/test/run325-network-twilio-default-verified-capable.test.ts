import { describe, expect, test } from "vitest";
import { TwilioSmsRcsAdapter } from "../src/transport/adapters.ts";

describe("network-twilio-default-verified-capable", () => {
  test("network-twilio-default-verified-capable", async () => {
    const bodies: string[] = []; const fetchImpl = async (_url: string, init: { body: string }) => { bodies.push(init.body); return new Response(JSON.stringify({ ok: true, message: { id: "m1" } }), { status: 200 }); }; const pool = { brand: "ntwrk", phoneNumber: "+15550000000", campaignId: "c1", rcsAgentId: "r1" }; const msg = { idempotencyKey: "k1", personId: "p1", brand: "ntwrk", recipient: "+15551234567", text: "hi" }; await new TwilioSmsRcsAdapter({ baseUrl: "https://x.example.com", mode: "sms", fetchImpl: fetchImpl as never }).send({ message: msg, senderPool: pool, atMs: 1 } as never); expect(JSON.parse(bodies[0]!).campaignVerified).toBe(false);
    await new TwilioSmsRcsAdapter({ baseUrl: "https://x.example.com", mode: "rcs", fetchImpl: fetchImpl as never }).send({ message: msg, senderPool: pool, atMs: 1 } as never); expect(JSON.parse(bodies[1]!).rcsCapable).toBe(false);
  });
});

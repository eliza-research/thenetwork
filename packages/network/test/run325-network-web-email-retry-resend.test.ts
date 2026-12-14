import { describe, expect, test } from "vitest";
import { WebPwaEmailAdapter } from "../src/transport/adapters.ts";

describe("network-web-email-retry-resend", () => {
  test("network-web-email-retry-resend", async () => {
    let calls = 0; const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); }; const adapter = new WebPwaEmailAdapter({ emailBaseUrl: "https://mail.example.com", fetchImpl: fetchImpl as never }); const req = { message: { idempotencyKey: "k1", personId: "p1", brand: "ntwrk", recipient: "+15551234567", email: "a@example.com", text: "hello" }, senderPool: { brand: "ntwrk", emailFrom: "hi@example.com" }, atMs: 1000 } as never; await adapter.send(req); await adapter.send(req); expect(calls).toBe(1);
    expect(adapter.delivered.length).toBe(1);
  });
});

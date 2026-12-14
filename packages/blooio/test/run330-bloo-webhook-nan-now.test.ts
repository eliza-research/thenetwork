import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-nan-now", () => {
  test("bloo-webhook-nan-now", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ type: "message.sent", id: "e1", data: { message_id: "m1" } }), Number.NaN) as { at?: number }; expect(ev.at).toBe(0);
    const ok = parseBlooioWebhook(JSON.stringify({ type: "message.sent", id: "e1", data: { message_id: "m1" } }), 123000) as { at?: number }; expect(ok.at).toBe(123000);
  });
});

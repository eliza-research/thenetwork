import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-envelope-timestamp-field", () => {
  test("bloo-envelope-timestamp-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", timestamp: 1750000000000, data: { message_id: "m1", sender: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.receivedAt).toBe(1750000000000);
  });
});

import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-message-data-timestamp", () => {
  test("bloo-message-data-timestamp", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "hi", timestamp: 1760000000 } }), 1790000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.receivedAt).toBe(1760000000000);
  });
});

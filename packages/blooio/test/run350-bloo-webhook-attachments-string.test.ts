import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-attachments-string", () => {
  test("bloo-webhook-attachments-string", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", created_at: 1760000000000, data: { message_id: "m1", sender: "+12125550101", text: "", attachments: "https://media.blooio.com/a.jpg" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]);
    const none = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", created_at: 1760000000000, data: { message_id: "m2", sender: "+12125550101", text: "hi", attachments: "https://evil.example/a.jpg" } }), 1760000000000);
    if (none.kind === "message") expect(none.mediaUrls).toEqual([]);
  });
});

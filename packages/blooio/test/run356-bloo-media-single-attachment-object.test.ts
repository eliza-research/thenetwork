import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-media-single-attachment-object", () => {
  test("bloo-media-single-attachment-object", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "look", attachments: { url: "https://media.blooio.com/a.jpg" } } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]);
    const blocked = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550101", text: "look", attachments: { url: "https://evil.example/a.jpg" } } }), 1760000000000);
    expect(blocked.kind).toBe("message");
    if (blocked.kind === "message") expect(blocked.mediaUrls).toEqual([]);
    const bareString = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550101", text: "look", attachments: "https://media.blooio.com/a.jpg" } }), 1760000000000);
    expect(bareString.kind).toBe("message");
    if (bareString.kind === "message") expect(bareString.mediaUrls).toEqual([]);
  });
});

import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-media-field-alias", () => {
  test("bloo-webhook-media-field-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "look", media: [{ url: "https://media.blooio.com/a.jpg" }] } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]);
    const emptyAtt = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.received", data: { message_id: "m2", sender: "+12125550101", text: "", attachments: [], media: [{ url: "https://media.blooio.com/b.jpg" }] } }), 1760000000000); expect(emptyAtt.kind).toBe("message"); if (emptyAtt.kind === "message") expect(emptyAtt.mediaUrls).toEqual(["https://media.blooio.com/b.jpg"]); const both = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.received", data: { message_id: "m3", sender: "+12125550101", text: "look", attachments: [{ url: "https://media.blooio.com/a.jpg" }], media: [{ url: "https://media.blooio.com/b.jpg" }] } }), 1760000000000); if (both.kind === "message") expect(both.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]); const emptyBoth = parseBlooioWebhook(JSON.stringify({ id: "e4", type: "message.received", data: { message_id: "m4", sender: "+12125550101", text: "", attachments: [], media: [] } }), 1760000000000); expect(emptyBoth.kind).toBe("ignored");
  });
});

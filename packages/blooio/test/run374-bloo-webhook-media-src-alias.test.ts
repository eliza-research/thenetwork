import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-media-src-alias", () => {
  test("bloo-webhook-media-src-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "look", attachments: [{ src: "https://media.blooio.com/a.jpg" }, { media_url: "https://media.blooio.com/b.jpg" }] } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.mediaUrls).toEqual(["https://media.blooio.com/a.jpg", "https://media.blooio.com/b.jpg"]);
  });
});

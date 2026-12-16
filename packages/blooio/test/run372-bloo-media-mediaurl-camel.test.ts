import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-media-mediaurl-camel", () => {
  test("bloo-media-mediaurl-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.received", data: { message_id: "m1", sender: "+12125550101", text: "look", attachments: [{ mediaUrl: "https://media.blooio.com/a.jpg" }] } }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]);
  });
});

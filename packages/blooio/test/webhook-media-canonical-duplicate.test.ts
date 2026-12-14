import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("parseBlooioWebhook canonical duplicate media", () => {
  test("the same media URL in canonical spellings reads once", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      id: "evt_1", type: "message.received", created_at: 1_760_000_000_000,
      data: {
        message_id: "msg_1", sender: "+12125550101", text: "photos",
        attachments: [
          "https://media.blooio.com/a.jpg",
          "https://MEDIA.BLOOIO.COM./a.jpg",
          "https://media.blooio.com:443/a.jpg",
          "https://media.blooio.com/b.jpg",
          "https://media.blooio.com/a.jpg?v=2",
        ],
      },
    }), 1_760_000_000_000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual([
        "https://media.blooio.com/a.jpg",
        "https://media.blooio.com/b.jpg",
        "https://media.blooio.com/a.jpg?v=2",
      ]);
    }
  });
});

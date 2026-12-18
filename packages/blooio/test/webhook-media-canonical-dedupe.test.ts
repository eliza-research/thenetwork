import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("parseBlooioWebhook canonical media dedupe", () => {
  test("host-case, root-dot and default-port spellings of one attachment read once", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      id: "evt_1", type: "message.received", created_at: 1_760_000_000_000,
      data: {
        message_id: "msg_1", sender: "+12125550101", text: "photos",
        attachments: [
          { url: "https://media.blooio.com/a.jpg" },
          { url: "https://MEDIA.blooio.com./a.jpg" },
          { url: "https://media.blooio.com:443/a.jpg" },
          { url: "https://media.blooio.com/a.jpg?x=1" },
          { url: "https://media.blooio.com/b.jpg" },
        ],
      },
    }), 1_760_000_000_000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual([
        "https://media.blooio.com/a.jpg",
        "https://media.blooio.com/a.jpg?x=1",
        "https://media.blooio.com/b.jpg",
      ]);
    }
  });
});

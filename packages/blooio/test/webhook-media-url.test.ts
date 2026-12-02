import { describe, expect, test } from "vitest";
import { isAllowedMediaUrl, parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("Blooio inbound media URL SSRF guard", () => {
  test("accepts standard HTTPS Blooio media URLs (including explicit default :443)", () => {
    expect(isAllowedMediaUrl("https://media.blooio.com/attachments/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https://media.blooio.com:443/attachments/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https://cdn.media.blooio.com/attachments/a.jpg")).toBe(true);
  });

  test("rejects userinfo credentials and non-default ports on allowlisted hosts", () => {
    expect(isAllowedMediaUrl("https://evil.com@media.blooio.com/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://user:pass@media.blooio.com/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com:8443/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("http://media.blooio.com/a.jpg")).toBe(false);
  });

  test("parseBlooioWebhook strips credentialed and non-default-port media URLs", () => {
    const raw = JSON.stringify({
      id: "evt_1",
      type: "message.received",
      created_at: 1_760_000_000_000,
      data: {
        message_id: "msg_1",
        sender: "+12125550101",
        text: "check this",
        attachments: [
          { url: "https://media.blooio.com/ok.jpg" },
          { url: "https://attacker.example@media.blooio.com/spoof.jpg" },
          { url: "https://media.blooio.com:8443/internal.jpg" },
        ],
      },
    });
    const ev = parseBlooioWebhook(raw, 1_760_000_000_000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual(["https://media.blooio.com/ok.jpg"]);
    }
  });
});

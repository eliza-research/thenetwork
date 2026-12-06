import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";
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

  test("BlooioClient bestEffort typing and read receipts set redirect error", async () => {
    const redirects: Array<RequestRedirect | undefined> = [];
    const client = new BlooioClient({
      apiKey: "synthetic-key",
      fetch: async (_input, init) => {
        redirects.push(init?.redirect);
        return new Response("{}", { status: 200 });
      },
    });
    await client.startTyping("chat-1");
    await client.stopTyping("chat-1");
    await client.markRead("chat-1");
    expect(redirects).toEqual(["error", "error", "error"]);
  });

  test("a 429 with an HTTP-date Retry-After is retryable, not blocked", async () => {
    const retryAt = new Date(Date.now() + 120_000).toUTCString();
    const client = new BlooioClient({
      apiKey: "synthetic-test-key",
      fetch: async () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": retryAt },
      }),
    });
    const err = await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "retry-after-date" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    if (err instanceof ChannelSendError) {
      expect(err.failure).toBe("retryable");
      expect(err.retryAfterMs).toBeGreaterThan(100_000);
      expect(err.retryAfterMs).toBeLessThanOrEqual(120_000);
    }
  });
});

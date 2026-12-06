import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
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
    const nowMs = Date.UTC(2026, 11, 6, 9, 0, 0);
    const clock = new SimClock(nowMs);
    const sendWith = async (retryAfter: string) => {
      const client = new BlooioClient({
        apiKey: "synthetic-test-key",
        clock,
        fetch: async () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": retryAfter },
        }),
      });
      return client.send({ to: "+12125550101", text: "hi", idempotencyKey: `retry-after-${retryAfter}` }).catch((e: unknown) => e);
    };

    const future = await sendWith(new Date(nowMs + 120_000).toUTCString());
    expect(future).toBeInstanceOf(ChannelSendError);
    if (future instanceof ChannelSendError) {
      expect(future.failure).toBe("retryable");
      expect(future.retryAfterMs).toBe(120_000);
    }

    const past = await sendWith(new Date(nowMs - 10_000).toUTCString());
    expect(past).toBeInstanceOf(ChannelSendError);
    if (past instanceof ChannelSendError) {
      expect(past.failure).toBe("retryable");
      expect(past.retryAfterMs).toBe(0);
    }

    const asctime = await sendWith("Sun Dec  6 09:02:00 2026");
    expect(asctime).toBeInstanceOf(ChannelSendError);
    if (asctime instanceof ChannelSendError) {
      expect(asctime.failure).toBe("retryable");
      expect(asctime.retryAfterMs).toBe(120_000);
    }

    const invalid = await sendWith("foo 1 GMT");
    expect(invalid).toBeInstanceOf(ChannelSendError);
    if (invalid instanceof ChannelSendError) {
      expect(invalid.failure).toBe("blocked");
      expect(invalid.retryAfterMs).toBeUndefined();
    }
  });
});

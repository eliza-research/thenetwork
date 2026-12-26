import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("parseBlooioWebhook type and channel case forms", () => {
  test("a capitalised envelope type and Twilio channel read like the canonical forms", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      id: "evt_1", type: "Message.Received", created_at: 1_760_000_000_000,
      data: { message_id: "msg_1", sender: "+12125550101", text: "hi", channel_type: "Twilio" },
    }), 1_760_000_000_000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.channel).toBe("twilio");
  });

  test("capitalised status and legacy event types still parse", () => {
    const status = parseBlooioWebhook(JSON.stringify({
      id: "evt_2", type: "MESSAGE.DELIVERED", created_at: 1_760_000_000_000,
      data: { message_id: "msg_1", channel_type: "TWILIO" },
    }), 1_760_000_000_000);
    expect(status.kind).toBe("status");
    if (status.kind === "status") expect(status.channel).toBe("twilio");
    const legacy = parseBlooioWebhook(JSON.stringify({
      event: "Message.Received", message_id: "msg_2", sender: "+12125550101", text: "hi",
    }), 1_760_000_000_000);
    expect(legacy.kind).toBe("message");
  });

  test("an unknown type is still ignored", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "evt_3", type: "Something.Else", data: {} }), 1_760_000_000_000);
    expect(ev.kind).toBe("ignored");
  });
});

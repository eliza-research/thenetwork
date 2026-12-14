import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-outbound-message", () => {
  test("blooio-webhook-outbound-message", () => {
    const body = JSON.stringify({ id: "evt1", type: "message.received", created_at: 1_700_000_000_000, data: { message_id: "m1", sender: "+12125550101", text: "hi", direction: "outbound" } });
    expect(parseBlooioWebhook(body, 1_700_000_000_000).kind).toBe("ignored");
    const inbound = JSON.stringify({ id: "evt2", type: "message.received", created_at: 1_700_000_000_000, data: { message_id: "m2", sender: "+12125550101", text: "hi", direction: "inbound" } });
    expect(parseBlooioWebhook(inbound, 1_700_000_000_000).kind).toBe("message");
  });
});

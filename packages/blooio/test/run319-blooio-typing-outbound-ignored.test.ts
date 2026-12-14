import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-typing-outbound-ignored", () => {
  test("blooio-typing-outbound-ignored", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "typing.started", data: { sender: "+15551234567", chat_id: "c1", direction: " Outbound " } }), 1000);
    expect(ev.kind).toBe("ignored");
    const inbound = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "typing.started", data: { sender: "+15551234567", chat_id: "c1", direction: "inbound" } }), 1000);
    expect(inbound.kind).toBe("typing");
  });
});

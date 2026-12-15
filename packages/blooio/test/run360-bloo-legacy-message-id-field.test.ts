import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-legacy-message-id-field", () => {
  test("bloo-legacy-message-id-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.received", id: "m9", sender: "+12125550101", text: "hi", timestamp: 1760000000 }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.messageId).toBe("m9");
  });
});

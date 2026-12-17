import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-legacy-text-body-field", () => {
  test("bloo-legacy-text-body-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m1", sender: "+12125550101", body: "hi there", timestamp: 1760000000 }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.text).toBe("hi there");
    const emptyText = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m2", sender: "+12125550101", text: "", body: "hi there", timestamp: 1760000000 }), 1760000000000);
    expect(emptyText.kind).toBe("message");
    if (emptyText.kind === "message") expect(emptyText.text).toBe("hi there");
    const blankText = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m3", sender: "+12125550101", text: " ", body: "hi there", timestamp: 1760000000 }), 1760000000000);
    expect(blankText.kind).toBe("message");
    if (blankText.kind === "message") expect(blankText.text).toBe("hi there");
    const precedence = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m4", sender: "+12125550101", text: "real text", body: "other text", timestamp: 1760000000 }), 1760000000000);
    expect(precedence.kind).toBe("message");
    if (precedence.kind === "message") expect(precedence.text).toBe("real text");
  });
});

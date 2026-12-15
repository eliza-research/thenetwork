import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-legacy-text-body-field", () => {
  test("bloo-legacy-text-body-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.received", message_id: "m1", sender: "+12125550101", body: "hi there", timestamp: 1760000000 }), 1760000000000);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.text).toBe("hi there");
  });
});
